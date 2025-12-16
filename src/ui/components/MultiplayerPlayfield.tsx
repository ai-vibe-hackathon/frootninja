/**
 * MultiplayerPlayfield Component
 * Split-screen layout for multiplayer mode
 * Shows your game on one side and opponent's synced game on the other
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { useHandData } from '@/cv'
import { useGameStore } from '@/state/gameStore'
import { useMultiplayerRoom, SeededRNG, updateRoomState, useWebRTC, type DataChannelMessage } from '@/multiplayer'
import { FruitGame } from '@/game'
import { useGestureDetection } from '@/services/useGestureDetection'
import { GestureTrailCanvas } from './GestureTrailCanvas'
import { MultiplayerHUD } from './MultiplayerHUD'
import { MultiplayerGameOver } from './MultiplayerGameOver'
import { WaitingRoom } from './WaitingRoom'

interface MultiplayerPlayfieldProps {
  onExit: () => void
}

export const MultiplayerPlayfield = ({ onExit }: MultiplayerPlayfieldProps) => {
  const { videoRef, status: handTrackerStatus } = useHandData()
  const { lastGesture } = useGestureDetection()
  const { resetCombo, reset } = useGameStore()
  
  const {
    roomId,
    roomState,
    seed,
    opponent,
    localPlayer,
    winner,
    isHost,
    syncScore,
    reportSlice,
    endGame,
    leaveRoom,
    rematch,
  } = useMultiplayerRoom()

  // Game refs
  const myCanvasRef = useRef<HTMLCanvasElement>(null)
  const opponentCanvasRef = useRef<HTMLCanvasElement>(null)
  const myGameRef = useRef<FruitGame | null>(null)
  const opponentGameRef = useRef<FruitGame | null>(null)
  const timerRef = useRef<number | null>(null)
  const syncIntervalRef = useRef<number | null>(null)
  const gameInitializedRef = useRef(false)

  // Local game state
  const [myScore, setMyScore] = useState(0)
  const [myCombo, setMyCombo] = useState(0)
  const [myMaxCombo, setMyMaxCombo] = useState(0)
  const [gameTime, setGameTime] = useState(30)
  const [isPlaying, setIsPlaying] = useState(false)
  const [countdown, setCountdown] = useState<number | null>(null)
  const [bombHit, setBombHit] = useState(false)
  const [gameEnded, setGameEnded] = useState(false)
  const [localStream, setLocalStream] = useState<MediaStream | null>(null)
  const [videoElement, setVideoElement] = useState<HTMLVideoElement | null>(null)
  const [opponentVideoElement, setOpponentVideoElement] = useState<HTMLVideoElement | null>(null)

  // P2P opponent data (real-time via data channel, falls back to Firestore)
  const [p2pOpponentScore, setP2pOpponentScore] = useState(0)
  const [p2pOpponentCombo, setP2pOpponentCombo] = useState(0)
  const opponentGameRefForSlice = useRef(opponentGameRef)
  opponentGameRefForSlice.current = opponentGameRef

  // Handle incoming P2P messages
  const handleDataMessage = useCallback((message: DataChannelMessage) => {
    if (message.type === 'score') {
      setP2pOpponentScore(message.score)
      setP2pOpponentCombo(message.combo)
      // maxCombo tracked but only used for final Firestore state
    } else if (message.type === 'slice') {
      // Trigger slice effect on opponent's game view
      opponentGameRefForSlice.current.current?.triggerSliceEffectAtPosition?.(message.x, message.y)
    }
  }, [])

  // WebRTC for opponent video + data channel - enable early and keep alive through finished state for rematch
  const { remoteStream, connectionState, isDataChannelOpen, sendMessage, reconnect: reconnectWebRTC } = useWebRTC({
    roomId,
    isHost,
    localStream,
    enabled: !!localStream && (roomState === 'waiting' || roomState === 'countdown' || roomState === 'playing' || roomState === 'finished'),
    onDataMessage: handleDataMessage,
  })

  // Attach remote stream to opponent video element
  // Uses state instead of ref so effect re-runs when video element mounts
  useEffect(() => {
    if (!opponentVideoElement || !remoteStream) return
    
    opponentVideoElement.srcObject = remoteStream
    
    // Explicitly play the video
    opponentVideoElement.play().catch(err => {
      console.error('[MultiplayerPlayfield] Failed to play opponent video:', err)
    })
  }, [remoteStream, opponentVideoElement])

  // Poll for local stream attachment - triggered when video element is assigned
  useEffect(() => {
    if (localStream) return // Already have stream
    if (!videoElement) return // No video element yet
    
    let attempts = 0
    const maxAttempts = 50 // 15 seconds max wait (50 * 300ms)
    
    const checkStream = () => {
      if (videoElement.srcObject instanceof MediaStream) {
        setLocalStream(videoElement.srcObject)
        return true
      }
      return false
    }

    // Check immediately
    if (checkStream()) return

    // Poll for stream
    const timer = window.setInterval(() => {
      if (checkStream()) {
        clearInterval(timer)
      } else if (++attempts >= maxAttempts) {
        console.warn('[MultiplayerPlayfield] Failed to capture local stream after', maxAttempts, 'attempts')
        clearInterval(timer)
      }
    }, 300)

    return () => clearInterval(timer)
  }, [localStream, videoElement])

  const handleVideoRef = useCallback(
    (node: HTMLVideoElement | null) => {
      if (node) {
        setVideoElement(node) // Trigger the polling effect
        
        node.addEventListener('play', () => {
          // Also try to capture stream when video starts playing
          if (node.srcObject instanceof MediaStream) {
            setLocalStream(node.srcObject)
          }
        })
      } else {
        setVideoElement(null)
      }
      videoRef(node)
    },
    [videoRef],
  )

  // Track previous room state to detect transitions
  const prevRoomStateRef = useRef<typeof roomState | null>(null)

  // Reset local state when room enters countdown (for rematch from both players)
  useEffect(() => {
    const prevState = prevRoomStateRef.current
    prevRoomStateRef.current = roomState

    // Detect transition from finished → countdown (rematch scenario)
    // Also reset on initial countdown if we had a previous game
    if (roomState === 'countdown' && (prevState === 'finished' || gameEnded)) {
      // Reconnect WebRTC for both players on rematch
      // This ensures fresh video connection after game over
      if (connectionState !== 'connected' && connectionState !== 'connecting') {
        reconnectWebRTC()
      }
      
      // Reset local state for this player
      setMyScore(0)
      setMyCombo(0)
      setMyMaxCombo(0)
      setGameTime(30)
      setIsPlaying(false)
      setGameEnded(false)
      gameInitializedRef.current = false

      // Reset P2P opponent state
      setP2pOpponentScore(0)
      setP2pOpponentCombo(0)

      // Dispose old games
      myGameRef.current?.dispose()
      opponentGameRef.current?.dispose()
      myGameRef.current = null
      opponentGameRef.current = null

      // Clear timers
      if (timerRef.current) {
        clearInterval(timerRef.current)
        timerRef.current = null
      }
    }
  }, [roomState, gameEnded])

  // Initialize games when entering playing state
  useEffect(() => {
    let countdownInterval: number | null = null
    let transitionTimer: number | null = null

    if (roomState === 'countdown') {
      // Reset and start countdown from 3
      setCountdown(3)

      countdownInterval = window.setInterval(() => {
        setCountdown((prev) => {
          if (prev === null) return prev
          if (prev <= 1) {
            if (countdownInterval) {
              clearInterval(countdownInterval)
              countdownInterval = null
            }
            return null
          }
          return prev - 1
        })
      }, 1000)

      // Host transitions to playing after countdown (3 seconds)
      if (isHost && roomId) {
        transitionTimer = window.setTimeout(() => {
          updateRoomState(roomId, 'playing')
        }, 3000)
      }
    } else {
      // Ensure countdown overlay is cleared when not in countdown state
      setCountdown(null)
    }

    return () => {
      if (countdownInterval) clearInterval(countdownInterval)
      if (transitionTimer) clearTimeout(transitionTimer)
    }
  }, [roomState, isHost, roomId])

  // Start game when countdown ends
  useEffect(() => {
    // Don't reinitialize if game has already ended or already initialized
    if (roomState === 'playing' && !isPlaying && seed && !gameEnded && !gameInitializedRef.current) {
      gameInitializedRef.current = true
      setIsPlaying(true)
      setGameTime(30)
      setMyScore(0)
      setMyCombo(0)
      setMyMaxCombo(0)

      // Delay to ensure canvas is properly rendered and sized in DOM
      setTimeout(() => {
        // Initialize my game with seeded RNG
        if (myCanvasRef.current && !myGameRef.current) {
          const game = new FruitGame(myCanvasRef.current)
          const rng = new SeededRNG(seed)
          game.setSeededRNG(rng)
          game.setOnFruitSpawn(() => {
            // Could sync spawn data if needed for opponent view
          })
          game.start()
          myGameRef.current = game
          // Ensure proper sizing after a short delay
          setTimeout(() => game.syncViewport(), 100)
        }

        // Initialize opponent's view with same seed
        if (opponentCanvasRef.current && !opponentGameRef.current) {
          const game = new FruitGame(opponentCanvasRef.current)
          const rng = new SeededRNG(seed) // Same seed = same spawns
          game.setSeededRNG(rng)
          game.start()
          opponentGameRef.current = game
          // Ensure proper sizing after a short delay
          setTimeout(() => game.syncViewport(), 100)
        }
      }, 100)

      // Score sync is now handled by the useEffect below that watches score changes
      // This avoids stale closure issues
    }
  }, [roomState, isPlaying, seed, gameEnded])

  // Separate effect for game timer to avoid cleanup issues
  useEffect(() => {
    if (isPlaying && roomState === 'playing') {
      timerRef.current = window.setInterval(() => {
        setGameTime((prev) => {
          if (prev <= 1) {
            // Time's up - stop timer
            if (timerRef.current) {
              clearInterval(timerRef.current)
              timerRef.current = null
            }
            return 0
          }
          return prev - 1
        })
      }, 1000)
    }

    return () => {
      if (timerRef.current) {
        clearInterval(timerRef.current)
        timerRef.current = null
      }
    }
  }, [isPlaying, roomState])

  // Handle gestures for slicing
  useEffect(() => {
    if (!isPlaying || !lastGesture || !myGameRef.current) {
      return
    }

    const result = myGameRef.current.handleGesture(lastGesture)
    if (result) {
      if (result.isBomb) {
        // Hit a bomb
        resetCombo()
        setMyCombo(0)
        setMyScore((prev) => Math.max(0, prev - 10))
        setBombHit(true)
        setTimeout(() => setBombHit(false), 200)
      } else {
        // Sliced a fruit
        const scoreDelta = 10
        const newScore = myScore + scoreDelta
        const newCombo = myCombo + 1
        const newMaxCombo = Math.max(myMaxCombo, newCombo)
        
        setMyScore(newScore)
        setMyCombo(newCombo)
        setMyMaxCombo(newMaxCombo)

        // Report slice via P2P data channel (real-time, <10ms)
        if (isDataChannelOpen) {
          sendMessage({
            type: 'slice',
            x: lastGesture.origin.x,
            y: lastGesture.origin.y,
            fruitId: result.fruitId,
          })
        } else if (roomId) {
          // Fallback to Firestore if data channel not available
          reportSlice(result.fruitId, { x: lastGesture.origin.x, y: lastGesture.origin.y })
        }
      }
    }
  }, [lastGesture, isPlaying, myScore, myCombo, myMaxCombo, isDataChannelOpen, sendMessage, roomId, reportSlice, resetCombo])

  // Sync score via P2P data channel (real-time) - Firestore only for final state
  useEffect(() => {
    if (isPlaying && isDataChannelOpen) {
      sendMessage({ type: 'score', score: myScore, combo: myCombo, maxCombo: myMaxCombo })
    }
  }, [myScore, myCombo, myMaxCombo, isPlaying, isDataChannelOpen, sendMessage])

  // Track last processed opponent slice to avoid duplicates (Firestore fallback)
  const lastOpponentSliceRef = useRef<string | null>(null)

  // Watch for opponent slice events via Firestore (fallback when data channel unavailable)
  useEffect(() => {
    // Skip if data channel is handling this
    if (isDataChannelOpen) return
    if (!isPlaying || !opponent?.lastSlice || !opponentGameRef.current) return
    
    const slice = opponent.lastSlice
    // Skip if we've already processed this slice
    if (lastOpponentSliceRef.current === slice.id) return
    lastOpponentSliceRef.current = slice.id

    // Trigger slice effect on opponent's game
    // The opponent's game has the same fruit spawns, so we can simulate the slice
    opponentGameRef.current.triggerSliceEffectAtPosition?.(slice.position.x, slice.position.y)
  }, [isPlaying, opponent?.lastSlice, isDataChannelOpen])

  // Compute opponent display values (prefer P2P data, fallback to Firestore)
  const opponentDisplayScore = isDataChannelOpen ? p2pOpponentScore : (opponent?.score || 0)
  const opponentDisplayCombo = isDataChannelOpen ? p2pOpponentCombo : (opponent?.combo || 0)

  const handleGameEnd = useCallback(async () => {
    setGameEnded(true)
    setIsPlaying(false)
    
    if (timerRef.current) {
      clearInterval(timerRef.current)
      timerRef.current = null
    }
    if (syncIntervalRef.current) {
      clearInterval(syncIntervalRef.current)
      syncIntervalRef.current = null
    }

    // Stop games
    myGameRef.current?.stop()
    opponentGameRef.current?.stop()

    // Final score sync to Firestore (required for winner determination)
    if (roomId) {
      await syncScore(myScore, myCombo, myMaxCombo)
      await endGame()
    }
  }, [roomId, myScore, myCombo, myMaxCombo, syncScore, endGame])

  // Handle game over when time reaches 0
  useEffect(() => {
    if (gameTime === 0 && isPlaying && !gameEnded) {
      handleGameEnd()
    }
  }, [gameTime, isPlaying, gameEnded, handleGameEnd])

  const handleRematch = useCallback(async () => {
    // Reconnect WebRTC if connection is not healthy
    if (connectionState !== 'connected' && connectionState !== 'connecting') {
      reconnectWebRTC()
    }
    
    // Reset room state in Firebase (triggers countdown for both players)
    // Local state reset is handled by the useEffect that watches for roomState === 'countdown'
    const success = await rematch()
    if (!success) {
      console.error('[MultiplayerPlayfield] Rematch failed')
    }
  }, [rematch, connectionState, reconnectWebRTC])

  const handleLeave = useCallback(async () => {
    // Cleanup
    myGameRef.current?.dispose()
    opponentGameRef.current?.dispose()
    myGameRef.current = null
    opponentGameRef.current = null

    if (timerRef.current) clearInterval(timerRef.current)
    if (syncIntervalRef.current) clearInterval(syncIntervalRef.current)

    await leaveRoom()
    reset()
    onExit()
  }, [leaveRoom, reset, onExit])

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      myGameRef.current?.dispose()
      opponentGameRef.current?.dispose()
      if (timerRef.current) clearInterval(timerRef.current)
      if (syncIntervalRef.current) clearInterval(syncIntervalRef.current)
    }
  }, [])

  // Game over screen
  if (roomState === 'finished') {
    return (
      <MultiplayerGameOver
        myScore={myScore}
        myMaxCombo={myMaxCombo}
        opponentScore={opponent?.score || 0}
        opponentMaxCombo={opponent?.maxCombo || 0}
        opponentName={opponent?.name || 'Opponent'}
        isWinner={winner.isWinner}
        isTie={winner.isTie}
        onRematch={handleRematch}
        onLeave={handleLeave}
      />
    )
  }

  // Waiting room - show lobby UI but keep video element mounted for WebRTC setup
  if (roomState === 'waiting') {
    return (
      <div className="multiplayer-playfield multiplayer-playfield--waiting">
        {/* Hidden video element to capture stream for WebRTC during waiting */}
        <video
          ref={handleVideoRef}
          className="multiplayer-playfield__video multiplayer-playfield__video--hidden"
          autoPlay
          playsInline
          muted
        />
        {/* Waiting room overlay */}
        <WaitingRoom onBack={handleLeave} isVideoConnected={connectionState === 'connected'} />
        {/* WebRTC connection status - shown during waiting */}
        <div className="multiplayer-playfield__webrtc-status">
          <span className={`webrtc-status-dot webrtc-status-dot--${
            handTrackerStatus === 'permission-denied' ? 'failed' 
            : !localStream ? 'initializing' 
            : connectionState
          }`} />
          {handTrackerStatus === 'initializing'
            ? 'Loading camera...'
            : handTrackerStatus === 'permission-denied'
              ? 'Camera access denied'
              : !localStream 
                ? 'Starting camera...'
                : connectionState === 'connected' 
                  ? 'Video connected' 
                  : connectionState === 'connecting' 
                    ? 'Connecting video...'
                    : opponent 
                      ? 'Waiting for opponent video...'
                      : 'Camera ready'}
        </div>
      </div>
    )
  }

  return (
    <div className="multiplayer-playfield">
      {/* Countdown overlay - rendered on top */}
      {countdown !== null && (
        <div className="multiplayer-countdown-overlay">
          <div className="multiplayer-countdown">
            <span className="multiplayer-countdown__number">{countdown}</span>
          </div>
          <h1 className="multiplayer-countdown__text">Get Ready!</h1>
        </div>
      )}

      {/* HUD */}
      <MultiplayerHUD
        myScore={myScore}
        myCombo={myCombo}
        opponentScore={opponentDisplayScore}
        opponentCombo={opponentDisplayCombo}
        timeRemaining={gameTime}
        myName={localPlayer?.name || 'You'}
        opponentName={opponent?.name || 'Opponent'}
      />

      {/* Exit button */}
      <button 
        className="game-menu-btn"
        onClick={handleLeave}
        aria-label="Exit game"
      >
        ✕
      </button>

      {/* Split-screen game areas */}
      <div className="multiplayer-playfield__games">
        {/* My game (left side) */}
        <div className="multiplayer-playfield__my-game">
          <video
            ref={handleVideoRef}
            className="multiplayer-playfield__video"
            autoPlay
            playsInline
            muted
          />
          <canvas ref={myCanvasRef} className="multiplayer-playfield__canvas" />
          <GestureTrailCanvas gesture={lastGesture ?? null} />
          {bombHit && <div className="bomb-flash-overlay" />}
          <div className="multiplayer-playfield__label">YOU</div>
        </div>

        {/* Divider */}
        <div className="multiplayer-playfield__divider" />

        {/* Opponent's game (right side) */}
        <div className="multiplayer-playfield__opponent-game">
          {/* Opponent's webcam feed via WebRTC */}
          <video
            ref={setOpponentVideoElement}
            className="multiplayer-playfield__video multiplayer-playfield__video--opponent"
            autoPlay
            playsInline
            muted
          />
          <canvas ref={opponentCanvasRef} className="multiplayer-playfield__canvas" />
          <div className="multiplayer-playfield__label">{opponent?.name || 'OPPONENT'}</div>
          {/* Opponent's score overlay */}
          {(opponentDisplayScore > 0 || opponent?.score !== undefined) && (
            <div className="multiplayer-playfield__opponent-score">
              {opponentDisplayScore.toLocaleString()}
            </div>
          )}
          {/* Connection status indicator */}
          {!remoteStream && (
            <div className="multiplayer-playfield__connecting">
              Connecting video...
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

