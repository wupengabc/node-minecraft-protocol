const states = require('../states')
const signedChatPlugin = require('./chat')
const uuid = require('uuid-1345')
const { concat } = require('../transforms/binaryStream')

module.exports = function (client, options) {
  client.serverFeatures = {}
  let configurationHandlers = null
  let configurationCommands
  client.on('ping', ({ id }) => {
    if (client.state === states.CONFIGURATION) client.write('pong', { id })
  })
  client.on('server_data', (packet) => {
    client.serverFeatures = {
      chatPreview: packet.previewsChat,
      enforcesSecureChat: packet.enforcesSecureChat // in LoginPacket v>=1.20.5
    }
  })

  client.on('login', (packet) => {
    if (packet.enforcesSecureChat) client.serverFeatures.enforcesSecureChat = packet.enforcesSecureChat
    const mcData = require('minecraft-data')(client.version)
    if (mcData.supportFeature('useChatSessions') && packet.onlineMode !== false && !options.disableChatSigning && client.profileKeys && client.cipher && client.session?.selectedProfile.id === client.uuid.replace(/-/g, '')) {
      client._session = {
        index: 0,
        uuid: uuid.v4fast()
      }

      client.write('chat_session_update', {
        sessionUUID: client._session.uuid,
        expireTime: client.profileKeys ? BigInt(client.profileKeys.expiresOn.getTime()) : undefined,
        publicKey: client.profileKeys ? client.profileKeys.public.export({ type: 'spki', format: 'der' }) : undefined,
        signature: client.profileKeys ? client.profileKeys.signatureV2 : undefined
      })
    }
  })

  client.once('success', onLogin)
  client.on('declare_commands', (packet) => {
    if (client.protocolVersion >= 778 && client.state === states.CONFIGURATION) configurationCommands = packet
  })

  function onLogin (packet) {
    const mcData = require('minecraft-data')(client.version)
    client.uuid = packet.uuid
    client.username = packet.username

    if (mcData.supportFeature('hasConfigurationState')) {
      const compressionRequested = client.protocolVersion >= 778 && (packet.options & 2) !== 0
      if (compressionRequested && !(client._loginCompressionThreshold >= 0)) {
        client.end('Invalid login compression options')
        client.emit('error', new Error('Login enabled compression without a valid threshold'))
        return
      }
      client.write('login_acknowledged', {})
      if (compressionRequested) client.compressionThreshold = client._loginCompressionThreshold
      delete client._loginCompressionThreshold
      enterConfigState(onReady)
      // Server can tell client to re-enter config state
      client.on('start_configuration', () => enterConfigState())
    } else {
      client.state = states.PLAY
      onReady()
    }

    function enterConfigState (finishCb) {
      if (client.state === states.CONFIGURATION) return

      clearConfigurationHandlers()

      const returningFromPlay = client.state === states.PLAY
      // The acknowledgement is a play-state packet. It tells the server that
      // the client is about to switch its parser to configuration.
      if (returningFromPlay) client.write('configuration_acknowledged', {})
      client.state = states.CONFIGURATION
      // Vanilla announces its brand once, on login, before Client Information.
      if (!returningFromPlay) {
        const brand = Buffer.from(options.brand ?? 'minecraft-protocol', 'utf8')
        client.write('custom_payload', {
          channel: 'minecraft:brand',
          data: concat('varint', brand.length, 'buffer', brand)
        })
      }
      // Mirror the vanilla client, which sends Client Information during the
      // configuration phase. Some servers (e.g. Hypixel) wait for it before
      // sending finish_configuration and will close the socket otherwise.
      // Defaults are vanilla-safe and can be overridden per-field via the
      // `clientSettings` option. A client that also sends Client Information in
      // the play state (e.g. mineflayer on its 'login' event) still takes
      // precedence there, exactly as the vanilla client re-sends settings. (#3623)
      const clientSettings = options.clientSettings || {}
      client.write('settings', {
        locale: clientSettings.locale ?? 'en_us',
        viewDistance: clientSettings.viewDistance ?? 10,
        chatFlags: clientSettings.chatFlags ?? 0,
        chatColors: clientSettings.chatColors ?? true,
        skinParts: clientSettings.skinParts ?? 127,
        mainHand: clientSettings.mainHand ?? 1,
        enableTextFiltering: clientSettings.enableTextFiltering ?? false,
        enableServerListing: clientSettings.enableServerListing ?? true,
        particleStatus: clientSettings.particleStatus ?? 'all'
      })
      const onSelectKnownPacks = () => {
        client.write('select_known_packs', { packs: [] })
      }
      const onCodeOfConduct = () => {
        client.write('accept_code_of_conduct', {})
      }
      const onFinishConfiguration = () => {
        clearConfigurationHandlers()
        client.write('finish_configuration', {})
        client.state = states.PLAY
        const commands = configurationCommands
        configurationCommands = undefined
        if (finishCb) finishCb(commands)
        else if (commands) client.emit('_configurationCommands', commands)
      }

      configurationHandlers = {
        onSelectKnownPacks,
        onCodeOfConduct,
        onFinishConfiguration
      }
      client.once('select_known_packs', onSelectKnownPacks)
      client.once('code_of_conduct', onCodeOfConduct)
      // Server should send finish_configuration on its own right after sending the client a dimension codec
      // for login (that has data about world height, world gen, etc) after getting a login success from client
      client.once('finish_configuration', onFinishConfiguration)
    }

    function clearConfigurationHandlers () {
      if (!configurationHandlers) return
      client.removeListener('select_known_packs', configurationHandlers.onSelectKnownPacks)
      client.removeListener('code_of_conduct', configurationHandlers.onCodeOfConduct)
      client.removeListener('finish_configuration', configurationHandlers.onFinishConfiguration)
      configurationHandlers = null
    }

    function onReady (commands) {
      if (mcData.supportFeature('signedChat')) {
        if (options.disableChatSigning && client.serverFeatures.enforcesSecureChat) {
          throw new Error('"disableChatSigning" was enabled in client options, but server is enforcing secure chat')
        }
        signedChatPlugin(client, options)
        if (commands) client.emit('_configurationCommands', commands)
      } else {
        client.on('chat', (packet) => {
          client.emit(packet.position === 0 ? 'playerChat' : 'systemChat', {
            formattedMessage: packet.message,
            sender: packet.sender,
            positionId: packet.position,
            verified: false
          })
        })
      }

      function unsignedChat (message) {
        client.write('chat', { message })
      }
      client.chat = client._signedChat || unsignedChat
      client.emit('playerJoin')
    }
  }
}
