'use strict'

const fetch = require('node-fetch')

async function sessionEndpoint (action, version, { agent, sessionServer }) {
  if (sessionServer) {
    const endpoint = action === 'verify' ? 'hasJoined' : action
    return new URL(`/session/minecraft/${endpoint}`, sessionServer)
  }
  const discovery = await fetch('https://discovery.minecraftservices.com/minecraft/client', {
    agent, headers: { 'X-Client-Version': version }, redirect: 'error', timeout: 10000
  })
  if (!discovery.ok) throw new Error('Minecraft session service discovery failed')
  const data = await discovery.json()
  const url = new URL(data.discovery.session.endpoints[action].uri)
  if (url.protocol !== 'https:') throw new Error('Minecraft session service requires HTTPS')
  return url
}

async function joinSession (client, options, digest) {
  const url = await sessionEndpoint('join', client.version, options)
  const result = await fetch(url, {
    method: 'POST',
    agent: options.agent,
    redirect: 'error',
    timeout: 10000,
    headers: { 'Content-Type': 'application/json', 'X-Client-Version': client.version },
    body: JSON.stringify({ accessToken: options.accessToken, selectedProfile: client.session.selectedProfile.id, serverId: digest })
  })
  if (!result.ok) throw new Error(`Minecraft session join failed (${result.status})`)
}

async function verifySession (client, options, digest) {
  const url = await sessionEndpoint('verify', client.version, options)
  url.searchParams.set('username', client.username)
  url.searchParams.set('serverId', digest)
  const result = await fetch(url, {
    agent: options.agent, headers: { 'X-Client-Version': client.version }, redirect: 'error', timeout: 10000
  })
  if (!result.ok || result.status === 204) throw new Error('Failed to verify Minecraft session')
  const profile = await result.json()
  if (typeof profile?.id !== 'string' || !/^[0-9a-f]{32}$/i.test(profile.id.replace(/-/g, ''))) throw new Error('Invalid Minecraft session profile')
  return profile
}

module.exports = { joinSession, verifySession }
