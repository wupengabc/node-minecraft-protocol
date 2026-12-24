'use strict'
const EventEmitter = require('events').EventEmitter
const compression = require('./transforms/compression')
const framing = require('./transforms/framing')
const states = require('./states')
const debug = require('debug')('minecraft-protocol')
const debugSkip = process.env.DEBUG_SKIP?.split(',') ?? []

const createSerializer = require('./transforms/serializer').createSerializer
const createDeserializer = require('./transforms/serializer').createDeserializer
const createCipher = require('./transforms/encryption').createCipher
const createDecipher = require('./transforms/encryption').createDecipher
const [readVarInt] = require('protodef').types.varint

const closeTimeout = 30 * 1000

function receiveStreamStatus (stream) {
  if (!stream) return undefined
  return {
    paused: stream.isPaused?.(),
    readableFlowing: stream.readableFlowing,
    readableLength: stream.readableLength,
    readableHighWaterMark: stream.readableHighWaterMark,
    writableLength: stream.writableLength,
    writableHighWaterMark: stream.writableHighWaterMark,
    writableNeedDrain: stream.writableNeedDrain,
    writing: stream._writableState?.writing,
    destroyed: stream.destroyed
  }
}

class Client extends EventEmitter {
  constructor (isServer, version, customPackets, hideErrors = false) {
    super()
    this.customPackets = customPackets
    this.version = version
    this.isServer = !!isServer
    this.splitter = framing.createSplitter()
    this.packetsToParse = {}
    this.compressor = null
    this.framer = framing.createFramer()
    this.cipher = null
    this.decipher = null
    this.decompressor = null
    this.ended = true
    this.latency = 0
    this.hideErrors = hideErrors
    this.closeTimer = null
    this._writeQueue = []
    this._priorityWriteQueue = []
    this._drainingWrites = false
    this._socketEventHistory = []
    this._socketActivityCount = 0
    this._ending = false
    this._outboundEnded = false
    this._mcBundle = []
    this._packetBodyObservers = new Set()
    this._receiveCounters = {
      packetBodies: 0,
      decodedPackets: 0,
      dispatchedPackets: 0,
      parserGeneration: 0,
      parserRebuilds: 0,
      listenerErrors: 0
    }
    // Always consume transform output immediately. Only final wire bytes wait
    // for the socket, so codec/transport changes cannot reinterpret a backlog.
    this.framer.on('data', (buffer) => {
      if (this.cipher) this.cipher.write(buffer)
      else this._queueWireBuffer(buffer)
    })
    this.framer.on('end', () => {
      if (this.cipher) this.cipher.end()
      else this._finishOutbound()
    })
    const mcData = require('minecraft-data')(version)
    this._supportFeature = mcData.supportFeature
    this.protocolVersion = mcData.version.version
    this.state = states.HANDSHAKING
    this._hasBundlePacket = mcData.supportFeature('hasBundlePacket')
  }

  get state () {
    return this.protocolState
  }

  // Upstream of the deserializer: the decompressor once compression is
  // negotiated, the splitter before that. Both error-recovery and normal
  // (re)wiring need to agree on this, so derive it in one place.
  get _deserializerSource () {
    return this.compressor ? this.decompressor : this.splitter
  }

  // Hard parse errors destroy the Transform. Re-piping to the old parser
  // would leave the receive pipeline stuck, so create a fresh one instead.
  _rebuildDeserializer () {
    this._receiveCounters.parserRebuilds++
    const source = this._deserializerSource
    const old = this.deserializer

    if (old) {
      source.unpipe(old)
      old.removeAllListeners()
      // The corpse may still hold buffered chunks; make sure it cannot keep
      // the process alive or emit late events.
      if (typeof old.destroy === 'function' && !old.destroyed) old.destroy()
    }

    this._attachDeserializer(this.protocolState)
    // A packet failed mid-stream; any partially collected bundle is now
    // untrustworthy.
    this._mcBundle = []
    source.pipe(this.deserializer)
  }

  setSerializer (state) {
    this.serializer = createSerializer({ isServer: this.isServer, version: this.version, state, customPackets: this.customPackets })
    const serializer = this.serializer
    serializer.on('data', (buffer) => this._writePacketBuffer(buffer))
    serializer.on('end', () => {
      if (this.compressor) this.compressor.end()
      else this.framer.end()
    })
    this._mcBundle = []
    this._attachDeserializer(state)

    // Build name-to-id reverse mappings for Configuration and Play debug logging
    this._packetNameToIdIn = null
    this._packetNameToIdOut = null
    if (debug.enabled && (state === states.CONFIGURATION || state === states.PLAY)) {
      try {
        const mcData = require('minecraft-data')(this.version)
        if (mcData && mcData.protocol) {
          const section = state === states.CONFIGURATION ? mcData.protocol.configuration : mcData.protocol.play
          if (section) {
            const inDir = this.isServer ? 'toServer' : 'toClient'
            const outDir = !this.isServer ? 'toServer' : 'toClient'
            const inPacket = section[inDir]?.types?.packet
            const outPacket = section[outDir]?.types?.packet
            if (inPacket) {
              const mappings = inPacket[1]?.[0]?.type?.[1]?.mappings
              if (mappings) {
                this._packetNameToIdIn = {}
                for (const [id, name] of Object.entries(mappings)) {
                  this._packetNameToIdIn[name] = id
                }
              }
            }
            if (outPacket) {
              const mappings = outPacket[1]?.[0]?.type?.[1]?.mappings
              if (mappings) {
                this._packetNameToIdOut = {}
                for (const [id, name] of Object.entries(mappings)) {
                  this._packetNameToIdOut[name] = id
                }
              }
            }
          }
        }
      } catch (e) { /* ignore errors in debug path */ }
    }

    this.splitter.recognizeLegacyPing = state === states.HANDSHAKING

    this.serializer.on('error', (e) => {
      let parts
      if (e.field) {
        parts = e.field.split('.')
        parts.shift()
      } else { parts = [] }
      const serializerDirection = !this.isServer ? 'toServer' : 'toClient'
      e.field = [state, serializerDirection].concat(parts).join('.')
      e.message = `Serialization error for ${e.field} : ${e.message}`
      this.emit('error', e)
    })
  }

  addPacketBodyObserver (listener) {
    if (typeof listener !== 'function') throw new TypeError('Packet body observer must be a function')
    const observer = { listener }
    this._packetBodyObservers.add(observer)
    return () => { this._packetBodyObservers.delete(observer) }
  }

  // A packet listener runs synchronously inside a parser push(). A throw must
  // not skip the Transform callback or prevent later listeners (e.g. keepalive
  // and configuration handlers) from running. rawListeners gives us the same
  // dispatch snapshot as EventEmitter, including its once-removal wrappers.
  _emitReceiveEvent (event, packet, ...args) {
    for (const listener of this.rawListeners(event)) {
      try {
        Reflect.apply(listener, this, args)
      } catch (error) {
        this._reportReceiveListenerError(event, packet, error)
      }
    }
  }

  _reportReceiveListenerError (event, packet, error) {
    const count = ++this._receiveCounters.listenerErrors
    const report = {
      at: Date.now(),
      count,
      event,
      state: packet?.state ?? this.protocolState,
      packetName: packet?.name,
      packetId: packet?.packetId
    }
    this._lastReceiveListenerError = report

    // Diagnostics may invoke client APIs themselves. Never recurse or let a
    // diagnostic listener failure escape back into a Transform.
    if (this._reportingReceiveListenerError) return
    this._reportingReceiveListenerError = true
    try {
      if (!this.hideErrors && (this._receiveListenerLogAt === undefined || report.at - this._receiveListenerLogAt >= 5000)) {
        this._receiveListenerLogAt = report.at
        try { console.error('[minecraft-protocol] receive listener threw:', event, report.state, report.packetName ?? '', { count }) } catch (_) {}
      }
      for (const listener of this.rawListeners('receiveListenerError')) {
        try { Reflect.apply(listener, this, [{ ...report, error }]) } catch (_) {}
      }
    } finally {
      this._reportingReceiveListenerError = false
    }
  }

  getReceiveDiagnostics () {
    const socket = this.socket
    return {
      ...this._receiveCounters,
      lastListenerError: this._lastReceiveListenerError ? { ...this._lastReceiveListenerError } : undefined,
      bundlePackets: this._mcBundle.length,
      droppedCompressedFrames: this.decompressor?.droppedFrames ?? 0,
      pendingFrameBytes: this.splitter.pendingFrameBytes,
      socket: socket ? { ...receiveStreamStatus(socket), bytesRead: socket.bytesRead } : undefined,
      inbound: {
        decipher: receiveStreamStatus(this.decipher),
        splitter: receiveStreamStatus(this.splitter),
        decompressor: receiveStreamStatus(this.decompressor),
        deserializer: receiveStreamStatus(this.deserializer)
      }
    }
  }

  // Creates the inbound parser for `state` and wires its handlers. Split out of
  // setSerializer so a destroyed parser can be replaced after a hard parse
  // error without disturbing the outbound codec or ordered wire-byte queue.
  _attachDeserializer (state) {
    this._receiveCounters.parserGeneration++
    this.deserializer = createDeserializer({
      isServer: this.isServer,
      version: this.version,
      state,
      packetsToParse:
      this.packetsToParse,
      customPackets: this.customPackets,
      noErrorLogging: this.hideErrors,
      onPacketBody: body => {
        this._receiveCounters.packetBodies++
        // Snapshot registrations and give each observer its own bytes. Neither
        // mutations nor exceptions may interfere with parsing or other listeners.
        for (const { listener } of Array.from(this._packetBodyObservers)) {
          try {
            const copy = Buffer.allocUnsafeSlow(body.length)
            body.copy(copy)
            listener(copy, state)
          } catch (_) {}
        }
      }
    })

    this.deserializer.on('error', (e) => {
      let parts = []
      if (e.field) {
        parts = e.field.split('.')
        parts.shift()
      }
      const deserializerDirection = this.isServer ? 'toServer' : 'toClient'
      e.field = [this.protocolState, deserializerDirection].concat(parts).join('.')

      // An unmapped or malformed framed packet can be isolated and skipped: the
      // splitter already consumed its exact frame, so later packets stay aligned.
      const isUnknownPacket = e.message && e.message.includes('is not in the mappings value')
      if (e.buffer && (!isUnknownPacket || this.protocolVersion >= 775)) {
        let packetId = e.packetId
        try {
          if (packetId === undefined) {
            const result = readVarInt(e.buffer, 0)
            packetId = result.value
            e.packetId = packetId
          }
        } catch (_) {
          packetId = undefined
        }
        // Keep the exact framed payload available for a schema fix. It is not
        // the preceding successfully decoded packet.
        e.packetBuffer = e.buffer
        e.packetHex = e.buffer.toString('hex')
        if (process.env.MINECRAFT_PROTOCOL_ERROR_DUMP) {
          try {
            require('fs').writeFileSync(process.env.MINECRAFT_PROTOCOL_ERROR_DUMP, e.buffer)
          } catch (dumpError) {
            if (!this.hideErrors) console.error('Failed to write malformed packet dump:', dumpError)
          }
        }
      }
      if (e.buffer && (!isUnknownPacket || this.protocolVersion >= 775)) {
        const payload = {
          buffer: e.buffer,
          state: this.protocolState,
          protocolVersion: this.protocolVersion,
          packetId: e.packetId,
          error: isUnknownPacket ? undefined : e
        }
        if (payload.error && !payload.error.message.includes('[packet 0x')) {
          payload.error.message = `[packet 0x${payload.packetId?.toString(16) ?? 'unknown'} | ${payload.buffer.length} bytes] ${payload.error.message}`
        }
        try {
          this._emitReceiveEvent(isUnknownPacket ? 'rawPacket' : 'malformedPacket', payload, payload)
        } finally {
          // The framed payload is isolated and discarded. Rebuild because
          // protodef destroys its parser for hard errors and may leave partial
          // bundle state behind.
          this._rebuildDeserializer()
        }
        return
      }

      // Always include the packet context. When the FullPacketParser did not
      // attach the framed payload (e.g. errors raised inside raw-protocol
      // native types), report the protocol state + direction so the failing
      // packet can still be correlated with wire dumps.
      const packetInfo = e.buffer
        ? `(packet 0x${e.packetId?.toString(16) ?? 'unknown'}, ${e.buffer.length} bytes, ${e.buffer.toString('hex').slice(0, 6)}...)`
        : `(protocol ${this.protocolVersion}, no framed payload attached)`
      e.message = `Parse error for ${e.field} ${packetInfo} : ${e.message}`
      this._rebuildDeserializer()
      // Without a framed payload there is no safe way to identify the corrupt
      // bytes and resume parsing, so retain the fatal connection error path.
      this.emit('error', e)
    })
    const emitPacket = (parsed) => {
      const { name, state } = parsed.metadata
      const packet = typeof name === 'number' ? { packetId: name, state } : { name, state }
      this._receiveCounters.dispatchedPackets++
      this._emitReceiveEvent('packet', packet, parsed.data, parsed.metadata, parsed.buffer, parsed.fullBuffer)
      this._emitReceiveEvent(String(name), packet, parsed.data, parsed.metadata)
      this._emitReceiveEvent('raw.' + name, packet, parsed.buffer, parsed.metadata)
      this._emitReceiveEvent('raw', packet, parsed.buffer, parsed.metadata)
    }
    this.deserializer.on('data', (parsed) => {
      this._receiveCounters.decodedPackets++
      parsed.metadata.name = parsed.data.name
      parsed.data = parsed.data.params
      parsed.metadata.state = state

      // For protocols 775/776 (26.1/26.2): when an inbound VarInt id is not in the current
      // state's packet table (name is numeric, params is undefined), emit 'rawPacket'
      // instead of normal packet events. Do NOT throw 'error', do NOT disconnect socket.
      // The read loop continues consuming subsequent packets normally.
      if (this.protocolVersion >= 775 && typeof parsed.metadata.name === 'number' && parsed.data === undefined) {
        const payload = {
          buffer: parsed.fullBuffer || parsed.buffer,
          state: this.protocolState,
          protocolVersion: this.protocolVersion,
          packetId: parsed.metadata.name
        }
        this._emitReceiveEvent('rawPacket', payload, payload)
        return
      }

      if (debug.enabled && !debugSkip.includes(parsed.metadata.name)) {
        const id = this._packetNameToIdIn?.[parsed.metadata.name]
        const idStr = id ? ` (${id})` : ''
        try {
          debug('read packet ' + state + '.' + parsed.metadata.name + idStr)
          debug('%O', parsed.data)
        } catch (_) {}
      }
      if (this._hasBundlePacket && parsed.metadata.name === 'bundle_delimiter') {
        if (this._mcBundle.length) { // End bundle
          // Clear _mcBundle before emitting so re-entrant packet processing
          // (e.g. a listener that triggers another emit) cannot corrupt the list.
          const bundle = this._mcBundle
          this._mcBundle = []
          bundle.forEach(emitPacket)
          emitPacket(parsed)
        } else { // Start bundle
          this._mcBundle.push(parsed)
        }
      } else if (this._mcBundle.length) {
        this._mcBundle.push(parsed)
        // Safety valve: if a bundle grows unexpectedly large (server bug or
        // version mismatch), flush and reset. Do NOT set _hasBundlePacket=false
        // — the server is still sending bundles and we must keep honouring them.
        if (this._mcBundle.length > 1024) {
          const oversized = this._mcBundle
          this._mcBundle = []
          oversized.forEach(emitPacket)
        }
      } else {
        emitPacket(parsed)
      }
    })
  }

  set state (newProperty) {
    const oldProperty = this.protocolState
    this.protocolState = newProperty

    if (this.serializer) {
      this._deserializerSource.unpipe(this.deserializer)

      this.serializer.removeAllListeners()
      this.deserializer.removeAllListeners()
    }
    this.setSerializer(this.protocolState)

    this._deserializerSource.pipe(this.deserializer)

    this._emitReceiveEvent('state', undefined, newProperty, oldProperty)
  }

  get compressionThreshold () {
    return this.compressor == null ? -2 : this.compressor.compressionThreshold
  }

  set compressionThreshold (threshold) {
    this.setCompressionThreshold(threshold)
  }

  setSocket (socket) {
    this.ended = false
    this._ending = false
    this._socketFailed = false
    this._lastSocketActivity = Date.now()
    this._lastSocketDataAt = null
    this._lastSocketEvent = null
    this._socketActivityCount = 0
    this._socketEventHistory = []

    const recordSocketEvent = (event, details = {}) => {
      const record = { event, at: Date.now(), ...details }
      this._lastSocketEvent = record
      this._socketEventHistory.push(record)
      if (this._socketEventHistory.length > 8) this._socketEventHistory.shift()
    }

    const endSocket = (event, record = true) => {
      if (this.ended) return
      if (record) recordSocketEvent(event)
      this.ended = true
      // Clear pending write queues so that a socket drain event firing after
      // the connection is closed cannot attempt to write to a reset socket
      // (which would produce a spurious "write ECONNRESET" error).
      this._writeQueue = []
      this._priorityWriteQueue = []
      clearTimeout(this.closeTimer)
      this.closeTimer = null
      socket.removeListener('end', onEnd)
      socket.removeListener('timeout', onTimeout)
      socket.removeListener('data', onSocketData)
      socket.removeListener('drain', onDrain)
      // A clean EOF must let the pipe deliver already accepted final packets.
      // An abrupt close/error cannot leave a suspended splitter holding a chunk.
      if (event !== 'end') {
        this._mcBundle = []
        this.splitter.destroy()
      }
      this.emit('end', this._endReason || 'socketClosed')
    }

    const onFatalError = (err) => {
      recordSocketEvent('error', {
        code: err.code,
        message: err.message
      })
      // Once we've already decided to end this connection (keepalive
      // timeout, a Velocity switch that never completed, or a normal
      // bot.end()/quit()), a socket error surfacing during teardown (e.g.
      // EPIPE from writing a FIN to an already-blackholed connection) is
      // expected noise, not a new problem. Emitting it as a second top-level
      // 'error' event produces a confusing, context-free message right after
      // the real error/reason has already been reported. Still record it for
      // diagnostics, but don't re-alarm consumers; endSocket() below still
      // fires 'end' with the original reason.
      if (this._ending || this.ended || this._socketFailed) {
        this._teardownError = { code: err.code, message: err.message, at: Date.now() }
        endSocket('error', false)
        return
      }
      this._socketFailed = true
      try {
        this.emit('error', err)
      } finally {
        endSocket('error', false)
      }
    }

    const onError = (err) => this.emit('error', err)
    const onSocketData = (data) => {
      // Record activity before packet parsing, which can be delayed by a large batch.
      this._lastSocketActivity = Date.now()
      this._lastSocketDataAt = this._lastSocketActivity
      this._socketActivityCount++
      recordSocketEvent('data', { bytes: data.length })
      this._emitReceiveEvent('socketActivity')
    }
    const onConnect = () => {
      recordSocketEvent('connect')
      this.emit('connect')
    }
    const onClose = () => endSocket('close')
    const onDrain = () => this._drainWriteQueue()
    const onEnd = () => endSocket('end')
    const onTimeout = () => endSocket('timeout')

    this.socket = socket

    if (this.socket.setNoDelay) { this.socket.setNoDelay(true) }

    this.socket.on('connect', onConnect)

    this.socket.on('error', onFatalError)
    this.socket.once('close', onClose)
    this.socket.on('end', onEnd)
    this.socket.on('timeout', onTimeout)
    this.socket.on('data', onSocketData)
    this.socket.on('drain', onDrain)
    this.framer.on('error', onError)
    this.splitter.on('error', onError)

    this.socket.pipe(this.splitter)
    this._drainWriteQueue()
  }

  end (reason) {
    if (this._ending || (this.ended && this.socket)) return
    this._endReason = reason
    this._ending = true
    // Finish the wire FIFO before ending the socket, including a final
    // disconnect packet written immediately before end().
    if (this.serializer) {
      this.serializer.end()
    } else {
      if (this.socket) this.socket.end()
    }
    if (this.socket && !this.ended) {
      this.closeTimer = setTimeout(
        this.socket.destroy.bind(this.socket),
        closeTimeout
      )
    }
  }

  setEncryption (sharedSecret, inboundSecret = sharedSecret, outboundIv = sharedSecret, inboundIv = inboundSecret) {
    if (this.cipher != null) { this.emit('error', new Error('Set encryption twice!')) }
    this.cipher = createCipher(sharedSecret, outboundIv)
    this.cipher.on('error', (err) => this.emit('error', err))
    this.cipher.on('data', (buffer) => this._queueWireBuffer(buffer))
    this.cipher.on('end', () => this._finishOutbound())
    this.decipher = createDecipher(inboundSecret, inboundIv)
    this.decipher.on('error', (err) => this.emit('error', err))
    this.socket.unpipe(this.splitter)
    this.socket.pipe(this.decipher).pipe(this.splitter)
  }

  setCompressionThreshold (threshold) {
    if (this.compressor == null) {
      this.compressor = compression.createCompressor(threshold)
      this.compressor.on('error', (err) => this.emit('error', err))
      this.compressor.on('data', (buffer) => this.framer.write(buffer))
      this.compressor.on('end', () => this.framer.end())
      this.decompressor = compression.createDecompressor(threshold, this.hideErrors)
      this.decompressor.on('error', (err) => this.emit('error', err))
      this.splitter.unpipe(this.deserializer)
      this.splitter.pipe(this.decompressor).pipe(this.deserializer)
    } else {
      this.decompressor.compressionThreshold = threshold
      this.compressor.compressionThreshold = threshold
    }
  }

  write (name, params) {
    this._queueWrite(name, params)
  }

  writePriority (name, params) {
    // Keep the API, but all packets must preserve the caller's chronology.
    this._queueWrite(name, params)
  }

  get writeBackpressured () {
    return this._writeQueue.length > 0 || !!this.socket?.writableNeedDrain
  }

  _queueWrite (name, params) {
    if (!this._acceptsNewWrites() || !this.serializer?.writable) return
    if (debug.enabled && !debugSkip.includes(name)) {
      const id = this._packetNameToIdOut?.[name]
      const idStr = id ? ` (${id})` : ''
      debug('writing packet ' + this.state + '.' + name + idStr)
      debug(params)
    }

    // Encode now rather than buffering named packets in a replaceable codec.
    // The transport transforms are synchronous and always consumed, so the
    // only backlog consists of final wire bytes.
    let buffer
    try {
      buffer = this.serializer.createPacketBuffer({ name, params })
    } catch (err) {
      // An error listener may try to send a disconnect packet. If that packet
      // is malformed too, do not recursively emit serialization errors.
      if (!this._serializationError) {
        this._serializationError = true
        try {
          this.serializer.emit('error', err)
        } finally {
          this._serializationError = false
        }
      }
      return
    }
    if (name === 'keep_alive') this._lastKeepAliveWriteAt = Date.now()
    this._writePacketBuffer(buffer)
  }

  _writePacketBuffer (buffer) {
    if (this.compressor) this.compressor.write(buffer)
    else this.framer.write(buffer)
  }

  _acceptsNewWrites () {
    // Before setSocket a caller can still queue initial wire bytes.
    return !this._ending && !this._socketFailed && !(this.ended && this.socket)
  }

  _queueWireBuffer (buffer) {
    if (this._socketFailed || (this.ended && this.socket)) return
    this._writeQueue.push(buffer)
    this._drainWriteQueue()
  }

  _finishOutbound () {
    this._outboundEnded = true
    this._drainWriteQueue()
  }

  _drainWriteQueue () {
    if (this._drainingWrites || this.ended || this._socketFailed || !this.socket?.writable) return
    this._drainingWrites = true
    try {
      while (!this.ended && !this._socketFailed && this._writeQueue.length && !this.socket.writableNeedDrain) {
        // A false return still accepts this buffer. Resume with the next one
        // on drain; replaying this one would corrupt framing/encryption.
        if (!this.socket.write(this._writeQueue.shift())) break
      }
      if (!this.ended && !this._socketFailed && this._outboundEnded && !this._writeQueue.length && !this.socket.writableEnded) this.socket.end()
    } finally {
      this._drainingWrites = false
    }
  }

  writeBundle (packets) {
    if (this._hasBundlePacket) this.write('bundle_delimiter', {})
    for (const [name, params] of packets) this.write(name, params)
    if (this._hasBundlePacket) this.write('bundle_delimiter', {})
  }

  writeRaw (buffer) {
    if (!this._acceptsNewWrites()) return
    const stream = this.compressor === null ? this.framer : this.compressor
    if (!stream.writable) { return }
    this._writePacketBuffer(buffer)
  }

  // TCP/IP-specific (not generic Stream) method for backwards-compatibility
  connect (port, host) {
    const options = { port, host }
    if (!this.options) this.options = options
    require('./client/tcp_dns')(this, options)
    options.connect(this)
  }
}

module.exports = Client
