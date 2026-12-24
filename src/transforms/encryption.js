const Transform = require('readable-stream').Transform
const crypto = require('crypto')
const aesjs = require('aes-js')

function createCipher (secret, iv = secret) {
  if (crypto.getCiphers().includes('aes-128-cfb8')) {
    return crypto.createCipheriv('aes-128-cfb8', secret, iv)
  }
  return new Cipher(secret, iv)
}

function createDecipher (secret, iv = secret) {
  if (crypto.getCiphers().includes('aes-128-cfb8')) {
    return crypto.createDecipheriv('aes-128-cfb8', secret, iv)
  }
  return new Decipher(secret, iv)
}

class Cipher extends Transform {
  constructor (secret, iv) {
    super()
    this.aes = new aesjs.ModeOfOperation.cfb(secret, iv, 1) // eslint-disable-line new-cap
  }

  _transform (chunk, enc, cb) {
    try {
      const res = this.aes.encrypt(chunk)
      cb(null, res)
    } catch (e) {
      cb(e)
    }
  }
}

class Decipher extends Transform {
  constructor (secret, iv) {
    super()
    this.aes = new aesjs.ModeOfOperation.cfb(secret, iv, 1) // eslint-disable-line new-cap
  }

  _transform (chunk, enc, cb) {
    try {
      const res = this.aes.decrypt(chunk)
      cb(null, res)
    } catch (e) {
      cb(e)
    }
  }
}

module.exports = {
  createCipher,
  createDecipher
}
