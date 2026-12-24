'use strict'

const crypto = require('crypto')

const saltSuffix = Buffer.alloc(24)
saltSuffix.writeBigUInt64BE(3195254534265565831n, 0)
saltSuffix.writeBigUInt64BE(8302438179253405948n, 8)
saltSuffix.writeBigUInt64BE(6794457759077931664n, 16)
const spki = { format: 'der', type: 'spki' }

function createPeer () {
  const keys = crypto.generateKeyPairSync('x25519')
  return { privateKey: keys.privateKey, publicKey: keys.publicKey.export(spki) }
}

function deriveSession (peer, remoteKey, protocolVersion, { salt, serverId, shouldAuthenticate }, username, isServer) {
  const remote = crypto.createPublicKey({ key: remoteKey, ...spki })
  if (remote.asymmetricKeyType !== 'x25519') throw new Error('Expected an X25519 public key')

  const shared = crypto.diffieHellman({ privateKey: peer.privateKey, publicKey: remote })
  const saltBytes = Buffer.alloc(8)
  saltBytes.writeBigInt64BE(BigInt(salt))
  const hkdfSalt = Buffer.concat([saltBytes, saltSuffix])
  const protocol = Buffer.alloc(4)
  protocol.writeInt32BE(protocolVersion)
  const names = `a=${serverId};b=${username}`
  const context = `${names};protocol=${protocolVersion}`
  const derive = (info, length) => Buffer.from(crypto.hkdfSync('sha256', shared, hkdfSalt, info, length))
  const serverKey = isServer ? peer.publicKey : remote.export(spki)
  const clientKey = isServer ? remote.export(spki) : peer.publicKey
  const signature = crypto.createHmac('sha256', derive(`verify;${names}`, 32))
    .update(protocol).update('+').update(saltBytes).update(Buffer.from([43, shouldAuthenticate ? 1 : 2]))
    .update(`+${serverId}+`).update(serverKey).update(`+${username}+`).update(clientKey).digest()
  const auth = crypto.createHmac('sha256', derive(`authenticate;${names}`, 32))
    .update(serverKey).update('+').update(clientKey).digest().subarray(0, 25)
  const serverToClient = derive(`a_to_b;${context}`, 16)
  const clientToServer = derive(`b_to_a;${context}`, 16)
  const [clientIv, serverIv] = connectionIvs(signature)
  return {
    signature,
    authDigest: base32Hex(auth),
    encryption: isServer ? [serverToClient, clientToServer, serverIv, clientIv] : [clientToServer, serverToClient, clientIv, serverIv]
  }
}

function connectionIvs (signature) {
  // Match vanilla's java.util.Random IV derivation, not JavaScript's PRNG.
  const hash = signature.reduce((value, byte) => (Math.imul(value, 31) + (byte << 24 >> 24)) | 0, 1)
  const multiplier = 0x5deece66dn
  let state = BigInt.asUintN(48, BigInt(hash) ^ multiplier)
  const ivs = Buffer.alloc(32)
  for (let i = 0; i < ivs.length; i += 4) {
    state = BigInt.asUintN(48, state * multiplier + 11n)
    ivs.writeUInt32LE(Number(state >> 16n), i)
  }
  // Vanilla's IVPair constructor orders server-to-client before client-to-server.
  return [ivs.subarray(16), ivs.subarray(0, 16)]
}

function base32Hex (bytes) {
  const alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUV'
  let bits = 0
  let value = 0
  let output = ''
  for (const byte of bytes) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      bits -= 5
      output += alphabet[(value >>> bits) & 31]
    }
  }
  return output
}

module.exports = { createPeer, deriveSession }
