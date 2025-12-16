/**
 * useWebRTC Hook
 * React hook for managing WebRTC video connection and data channel
 */

import { useEffect, useRef, useState, useCallback } from 'react'
import { createPeerConnection, closePeerConnection, type WebRTCConnection } from './webrtcService'
import type { DataChannelMessage } from './types'

interface UseWebRTCOptions {
  roomId: string | null
  isHost: boolean
  localStream: MediaStream | null
  enabled: boolean
  onDataMessage?: (message: DataChannelMessage) => void
}

export function useWebRTC({ roomId, isHost, localStream, enabled, onDataMessage }: UseWebRTCOptions) {
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null)
  const [connectionState, setConnectionState] = useState<RTCPeerConnectionState | 'idle'>('idle')
  const [dataChannelState, setDataChannelState] = useState<RTCDataChannelState | 'idle'>('idle')
  const [reconnectTrigger, setReconnectTrigger] = useState(0)
  const connectionRef = useRef<WebRTCConnection | null>(null)
  const dataChannelRef = useRef<RTCDataChannel | null>(null)
  const onDataMessageRef = useRef(onDataMessage)

  // Keep callback ref updated
  useEffect(() => {
    onDataMessageRef.current = onDataMessage
  }, [onDataMessage])

  // Handle remote stream callback
  const handleRemoteStream = useCallback((stream: MediaStream) => {
    setRemoteStream(stream)
  }, [])

  // Handle data channel setup
  const handleDataChannel = useCallback((channel: RTCDataChannel) => {
    dataChannelRef.current = channel
    setDataChannelState(channel.readyState)

    channel.onmessage = (event) => {
      try {
        const message = JSON.parse(event.data) as DataChannelMessage
        onDataMessageRef.current?.(message)
      } catch (error) {
        console.error('[WebRTC] Failed to parse data channel message:', error)
      }
    }

    channel.onclose = () => {
      setDataChannelState('closed')
    }

    channel.onerror = (error) => {
      console.error('[WebRTC] Data channel error:', error)
    }
  }, [])

  // Send message via data channel
  const sendMessage = useCallback((message: DataChannelMessage) => {
    const channel = dataChannelRef.current
    if (channel && channel.readyState === 'open') {
      try {
        channel.send(JSON.stringify(message))
      } catch (error) {
        console.error('[WebRTC] Failed to send message:', error)
      }
    }
  }, [])

  // Force reconnection (useful for rematch when connection was lost)
  const reconnect = useCallback(() => {
    // Close existing connection if any
    if (connectionRef.current && roomId) {
      closePeerConnection(connectionRef.current, roomId, isHost ? 'host' : 'guest')
      connectionRef.current = null
      dataChannelRef.current = null
      setRemoteStream(null)
      setConnectionState('idle')
      setDataChannelState('idle')
    }
    // Trigger effect to create new connection
    setReconnectTrigger(prev => prev + 1)
  }, [roomId, isHost])

  // Setup WebRTC connection when conditions are met
  useEffect(() => {
    if (!enabled || !roomId || !localStream) {
      return
    }

    // Don't create new connection if one already exists and is healthy
    if (connectionRef.current) {
      const state = connectionRef.current.peerConnection.connectionState
      if (state === 'connected' || state === 'connecting') {
        return
      }
      // Connection exists but is unhealthy, close it first
      closePeerConnection(connectionRef.current, roomId, isHost ? 'host' : 'guest')
      connectionRef.current = null
    }

    let mounted = true

    const setupConnection = async () => {
      const connection = await createPeerConnection(
        roomId,
        isHost ? 'host' : 'guest',
        isHost,
        localStream,
        handleRemoteStream,
        handleDataChannel
      )

      if (!mounted) {
        if (connection) {
          closePeerConnection(connection, roomId, isHost ? 'host' : 'guest')
        }
        return
      }

      if (connection) {
        connectionRef.current = connection
        
        // Monitor connection state
        connection.peerConnection.onconnectionstatechange = () => {
          const state = connection.peerConnection.connectionState
          setConnectionState(state)
        }
        
        setConnectionState(connection.peerConnection.connectionState)
      }
    }

    setupConnection()

    return () => {
      mounted = false
      if (connectionRef.current) {
        closePeerConnection(connectionRef.current, roomId, isHost ? 'host' : 'guest')
        connectionRef.current = null
        dataChannelRef.current = null
        setRemoteStream(null)
        setConnectionState('idle')
        setDataChannelState('idle')
      }
    }
  }, [enabled, roomId, isHost, localStream, handleRemoteStream, handleDataChannel, reconnectTrigger])

  return {
    remoteStream,
    connectionState,
    dataChannelState,
    isConnected: connectionState === 'connected',
    isDataChannelOpen: dataChannelState === 'open',
    sendMessage,
    reconnect,
  }
}

