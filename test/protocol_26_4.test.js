'use strict'
/* eslint-env mocha */

const assert = require('assert')
const http = require('http')
const crypto = require('crypto')
const { once } = require('events')
const mc = require('../src')
const minecraftData = require('minecraft-data')
const { deriveSession } = require('../src/transforms/sessionKeys')
const installPlay = require('../src/client/play')

// Generated with SessionKeyExchange and IVGenerator from the matching vanilla JAR.
const sessionVectors = {
  778: [
    '9522a208d49b42ffb93773d815dd4f079e0e371ddb5756f97c6f4928b4f358f8',
    '83580b46d2d264167a96d55c13408c5b', 'c0fd1600432e981ffc56a39b34f95bd7',
    '1e437344c2ab30343e8615c0e7dae851', '11042d54df5eddb02c2bfa0bc766195d'
  ],
  779: [
    '16d4bb9dd4769b6a660c216ceefbc108de640885f281613b6abb2b0b194af945',
    '26c3fb683265ec394734f49ca2ed65eb', '37d23a9787b7e5de70d135e33d7eac86',
    '8f8b9fd7a235608c080775213bea4d6d', '245d42c00cd71e1f6bba25cf058ad00f'
  ]
}

function fixturePeer (sample) {
  const key = Buffer.concat([Buffer.from('302e020100300506032b656e04220420', 'hex'), Buffer.alloc(32, sample)])
  const privateKey = crypto.createPrivateKey({ key, type: 'pkcs8', format: 'der' })
  return { privateKey, publicKey: crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' }) }
}

for (const [version, protocolVersion] of [['26.4', 778], ['26.4.1', 779]]) {
  describe(`Java ${version} (${protocolVersion})`, function () {
    it('compiles all initial protocol states in both directions without changing the advertised protocol', function () {
      const mcData = minecraftData(version)
      assert.strictEqual(mcData.version.version, protocolVersion)
      assert.ok(mc.supportedVersions.includes(version))
      for (const state of Object.values(mc.states).filter(state => typeof state === 'string')) {
        for (const isServer of [false, true]) {
          mc.createSerializer({ version, state, isServer })
          mc.createDeserializer({ version, state, isServer })
        }
      }
    })

    it('uses vanilla login option IDs and fixed-size session signatures', function () {
      const state = mc.states.LOGIN
      for (const compiled of [false, true]) {
        const client = mc.createSerializer({ version, state, compiled })
        const server = mc.createSerializer({ version, state, isServer: true, compiled })
        assert.deepStrictEqual(server.createPacketBuffer({ name: 'apply_options', params: { options: 1 } }), Buffer.from('0601', 'hex'))
        assert.deepStrictEqual(client.createPacketBuffer({ name: 'options_applied', params: {} }), Buffer.from('05', 'hex'))
        const signature = Buffer.alloc(32, 0xa1)
        const publicKey = Buffer.from([1, 2, 3])
        assert.deepStrictEqual(client.createPacketBuffer({ name: 'encryption_begin', params: { publicKey, signature } }), Buffer.concat([Buffer.from('0103010203', 'hex'), signature]))
        assert.throws(() => client.createPacketBuffer({ name: 'encryption_begin', params: { publicKey, signature: signature.subarray(1) } }), /Expected 32 bytes/)
      }
    })

    it('preserves equipment continuation bits on success and on a partial read', function () {
      const state = mc.states.PLAY
      for (const compiled of [false, true]) {
        const serializer = mc.createSerializer({ version, state, isServer: true, compiled })
        const deserializer = mc.createDeserializer({ version, state, compiled })
        const packet = { name: 'entity_equipment', params: { entityId: 1, equipments: [{ slot: 0, item: { itemCount: 0 } }, { slot: 1, item: { itemCount: 0 } }] } }
        const wire = serializer.createPacketBuffer(packet)
        assert.strictEqual(wire[2], 0x80)
        const original = Buffer.from(wire)
        const decoded = deserializer.parsePacketBuffer(wire)
        assert.deepStrictEqual(decoded.data, packet)
        assert.deepStrictEqual(wire, original)
        const truncated = wire.subarray(0, 3)
        assert.throws(() => deserializer.parsePacketBuffer(truncated), err => err.partialReadError)
        assert.deepStrictEqual(wire, original)
      }
    })

    it('matches the vanilla key exchange, digests and directional IVs', function () {
      const host = fixturePeer(17)
      const client = fixturePeer(34)
      const params = { salt: -72623859790382856n, serverId: 'server', shouldAuthenticate: true }
      const session = deriveSession(client, host.publicKey, protocolVersion, params, 'ProtocolFixture', false)
      const server = deriveSession(host, client.publicKey, protocolVersion, params, 'ProtocolFixture', true)
      assert.deepStrictEqual([session.signature, ...session.encryption].map(value => value.toString('hex')), sessionVectors[protocolVersion])
      assert.strictEqual(Buffer.from(session.authDigest, 'ascii').toString('hex'), '4a334839314d354b4a3936504b384f37464d33303843435256414136444631335242454744304931')
      const [outKey, inKey, outIv, inIv] = session.encryption
      assert.deepStrictEqual(server.encryption, [inKey, outKey, inIv, outIv])
    })

    it('loads configuration commands before emitting playerJoin', function () {
      const client = new mc.Client(false, version)
      client.state = mc.states.LOGIN
      const writes = []
      client.write = (name, params) => writes.push({ name, params })
      installPlay(client, {})
      client.emit('success', { uuid: '00112233-4455-6677-8899-aabbccddeeff', username: 'ProtocolFixture', options: 0 })
      assert.strictEqual(client.state, mc.states.CONFIGURATION)
      client.emit('declare_commands', {
        nodes: [
          { children: [1] },
          { children: [2], extraNodeData: { name: 'say' } },
          { children: [], extraNodeData: { name: 'message', parser: 'minecraft:message' } }
        ],
        rootIndex: 0
      })
      client._session = { index: 0 }
      client.profileKeys = {}
      let signedMessage
      client.once('playerJoin', () => {
        client.signMessage = (message) => {
          signedMessage = message
          return Buffer.alloc(256)
        }
        client.chat('/say hello')
      })
      client.emit('finish_configuration')
      assert.strictEqual(signedMessage, 'hello')
      assert.strictEqual(writes.at(-1).name, 'chat_command_signed')
    })

    for (const online of [false, true]) {
      it(`negotiates login and configuration over TCP (${online ? 'stub session service' : 'offline and version auto-detection'})`, async function () {
        const username = 'ProtocolFixture'
        const id = 'a12a6367bb0f4347bc1b42f582da17ff'
        const testAccessToken = Buffer.from(username).toString('base64')
        let joined
        let sessionService
        let sessionServer
        if (online) {
          sessionService = http.createServer(async (req, res) => {
            const url = new URL(req.url, 'http://localhost')
            if (req.method === 'POST' && url.pathname === '/session/minecraft/join') {
              const chunks = []
              for await (const chunk of req) chunks.push(chunk)
              joined = JSON.parse(Buffer.concat(chunks).toString())
              res.writeHead(204).end()
            } else if (url.pathname === '/session/minecraft/hasJoined' && url.searchParams.get('serverId') === joined?.serverId && url.searchParams.get('username') === username) {
              res.writeHead(joined.accessToken === testAccessToken ? 200 : 204, { 'content-type': 'application/json' }).end(JSON.stringify({ id, name: username, properties: [] }))
            } else {
              res.writeHead(404).end()
            }
          }).listen(0, '127.0.0.1')
          await once(sessionService, 'listening')
          sessionServer = `http://127.0.0.1:${sessionService.address().port}`
        }
        const host = '127.0.0.1'
        const server = mc.createServer({ version, host, port: 0, 'online-mode': online, sessionServer, registryCodec: {}, hideErrors: true })
        let client
        try {
          await once(server, 'listening')
          const serverReady = once(server, 'playerJoin')
          client = mc.createClient({
            username,
            host,
            port: server.socketServer.address().port,
            version: online ? version : false,
            sessionServer,
            hideErrors: true,
            auth: online
              ? (client, options) => {
                  client.username = username
                  client.session = { selectedProfile: { id, name: username } }
                  options.haveCredentials = true
                  options.accessToken = testAccessToken
                  options.connect(client)
                }
              : 'offline'
          })
          let atSuccess
          client.on('compress', () => { atSuccess = client.compressionThreshold })
          const [, [peer]] = await Promise.all([once(client, 'playerJoin'), serverReady])
          assert.strictEqual(atSuccess, -2)
          assert.strictEqual(client.protocolVersion, protocolVersion)
          assert.strictEqual(peer.compressionThreshold, 256)
          assert.strictEqual(client.compressionThreshold, 256)
          assert.strictEqual(Boolean(client.cipher && peer.cipher), online)
          if (online) {
            assert.match(joined.serverId, /^[0-9A-V]{40}$/)
            assert.deepStrictEqual(joined, { accessToken: testAccessToken, selectedProfile: id, serverId: joined.serverId })
          }
        } finally {
          client?.socket?.destroy()
          server.close()
          sessionService?.close()
        }
      })
    }
  })
}
