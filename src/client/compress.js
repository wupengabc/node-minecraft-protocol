const states = require('../states')

module.exports = function (client, options) {
  client.once('compress', onCompressionRequest)
  client.on('set_compression', onCompressionRequest)

  function onCompressionRequest (packet) {
    if (client.protocolVersion >= 778 && client.state === states.LOGIN) client._loginCompressionThreshold = packet.threshold
    else client.compressionThreshold = packet.threshold
  }
  // TODO: refactor with transforms/compression.js -- enable it here
}
