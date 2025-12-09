# @marianmeres/signaling - Agent Reference

## Overview

A WebRTC signaling server built with Demino. Uses Server-Sent Events (SSE) for real-time communication instead of WebSockets. Designed for testing and simple production scenarios.

**Package:** `jsr:@marianmeres/signaling`
**Runtime:** Deno
**Dependencies:** `@marianmeres/demino`

## Core Concepts

### What is a Signaling Server?

A signaling server relays messages between WebRTC peers during connection establishment. It does NOT handle media/data - only the initial handshake:

1. **SDP Exchange** - Session descriptions (offer/answer) describing media capabilities
2. **ICE Candidates** - Network path information for peer discovery
3. **Presence** - Notification when peers join/leave rooms

### Architecture

```
Peer A                    Signaling Server                    Peer B
   │                            │                                │
   │─── GET /room/demo/alice ──>│ (SSE connection)               │
   │<── event: connected ───────│                                │
   │                            │<─── GET /room/demo/bob ────────│
   │<── event: peer-joined ─────│──── event: connected ─────────>│
   │                            │                                │
   │─── POST /room/demo/alice ─>│ (offer to bob)                 │
   │                            │──── event: signal ────────────>│
   │                            │                                │
   │                            │<─── POST /room/demo/bob ───────│
   │<── event: signal ──────────│ (answer to alice)              │
   │                            │                                │
   └────────────────── Direct P2P Connection ───────────────────>│
```

## API Reference

### Factory Function

```ts
import { createSignaling } from "jsr:@marianmeres/signaling";

const signaling = createSignaling(options?: SignalingOptions): Demino;
```

### SignalingOptions

```ts
interface SignalingOptions {
  mountPath?: string;         // Route prefix (default: "/signal")
  maxRoomAge?: number;        // Room cleanup timeout in ms (default: 300000 = 5 min)
  maxPeerAge?: number;        // Peer cleanup timeout in ms (default: 120000 = 2 min)
  cors?: boolean;             // Enable CORS headers (default: true)
  debug?: boolean;            // Enable debug logging (default: false)
  heartbeatInterval?: number; // SSE heartbeat interval in ms (default: 15000 = 15 sec, 0 to disable)
}
```

### HTTP Endpoints

All endpoints are relative to `mountPath` (default: `/signal`).

#### GET /room/[roomId]/[peerId]

Opens an SSE connection for the peer. Implicitly joins the room.

**Response:** `text/event-stream`

**SSE Events:**

| Event | Data | Description |
|-------|------|-------------|
| `connected` | `{ peerId, roomId, peers: string[] }` | Connection established, includes existing peers |
| `peer-joined` | `{ peerId }` | Another peer joined the room |
| `peer-left` | `{ peerId }` | A peer left the room |
| `signal` | `{ from, type, payload }` | Incoming signal from another peer |

**Notes:**
- If peer ID already exists in room, old connection is closed and new one takes over (allows reconnection)

#### POST /room/[roomId]/[peerId]

Sends a signal to another peer. Requires active SSE connection first.

**Request Body:**

```ts
{
  to: string;                              // Target peer ID
  type: "offer" | "answer" | "candidate";  // Signal type
  payload: any;                            // SDP or ICE candidate data
}
```

**Success Response:** `{ ok: true }`

**Error Responses:**
- `400` - Invalid JSON, missing fields, or invalid signal type
- `404` - Room not found, sender not connected, or target peer not found
- `500` - Failed to send signal

#### GET /room/[roomId]

Get room information (list of connected peers).

**Response:**

```ts
{
  roomId: string;
  peers: string[];  // List of peer IDs
}
```

Returns empty `peers` array for non-existent rooms (does not create room).

#### GET /example/*

Static example files (if `examplePath` option is provided).

## Usage Patterns

### Standalone Server

```ts
// Run from JSR
// deno run --allow-net jsr:@marianmeres/signaling/server

// Or programmatically
import { createSignaling } from "jsr:@marianmeres/signaling";

const signaling = createSignaling({ debug: true });
Deno.serve({ port: 9090 }, signaling);
```

### As Middleware

```ts
import { demino, deminoCompose } from "jsr:@marianmeres/demino";
import { createSignaling } from "jsr:@marianmeres/signaling";

const app = demino();
app.get("/", () => "My App");

const signaling = createSignaling({ mountPath: "/signal" });

Deno.serve(deminoCompose([app, signaling]));
```

### Browser Client

```ts
class SignalingClient {
  constructor(serverUrl: string, roomId: string, peerId: string) {
    this.url = `${serverUrl}/room/${roomId}/${peerId}`;
  }

  connect(): Promise<{ peerId: string; roomId: string; peers: string[] }> {
    return new Promise((resolve, reject) => {
      this.eventSource = new EventSource(this.url);

      this.eventSource.addEventListener("connected", (e) => {
        resolve(JSON.parse(e.data));
      });

      this.eventSource.addEventListener("peer-joined", (e) => {
        this.onPeerJoined?.(JSON.parse(e.data).peerId);
      });

      this.eventSource.addEventListener("peer-left", (e) => {
        this.onPeerLeft?.(JSON.parse(e.data).peerId);
      });

      this.eventSource.addEventListener("signal", (e) => {
        this.onSignal?.(JSON.parse(e.data));
      });

      this.eventSource.onerror = reject;
    });
  }

  async send(to: string, type: string, payload: any): Promise<void> {
    await fetch(this.url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ to, type, payload }),
    });
  }

  disconnect(): void {
    this.eventSource?.close();
  }
}
```

### WebRTC Integration

```ts
// Caller (initiates connection)
const pc = new RTCPeerConnection(config);
const signaling = new SignalingClient(SERVER_URL, "room", "alice");

signaling.onPeerJoined = async (peerId) => {
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  await signaling.send(peerId, "offer", offer);
};

signaling.onSignal = async ({ from, type, payload }) => {
  if (type === "answer") {
    await pc.setRemoteDescription(payload);
  } else if (type === "candidate") {
    await pc.addIceCandidate(payload);
  }
};

pc.onicecandidate = ({ candidate }) => {
  if (candidate) signaling.send(targetPeerId, "candidate", candidate);
};

await signaling.connect();
```

```ts
// Callee (responds to connection)
const pc = new RTCPeerConnection(config);
const signaling = new SignalingClient(SERVER_URL, "room", "bob");

signaling.onSignal = async ({ from, type, payload }) => {
  if (type === "offer") {
    await pc.setRemoteDescription(payload);
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    await signaling.send(from, "answer", answer);
  } else if (type === "candidate") {
    await pc.addIceCandidate(payload);
  }
};

pc.onicecandidate = ({ candidate }) => {
  if (candidate) signaling.send(targetPeerId, "candidate", candidate);
};

await signaling.connect();
```

### Bidirectional Audio

When implementing bidirectional WebRTC audio, the **answerer** (callee) requires special transceiver handling. The key insight:

- **Offerer**: Simply call `addTrack()` before creating the offer
- **Answerer**: Must use `replaceTrack()` on the existing transceiver from the offer (identified by `mid !== null`), NOT `addTrack()`

```ts
// ANSWERER: After setRemoteDescription(offer)
const transceivers = pc.getTransceivers();
const audioTransceiver = transceivers.find(
  (t) => t.mid !== null && t.receiver.track?.kind === "audio"
);

if (audioTransceiver) {
  await audioTransceiver.sender.replaceTrack(localAudioTrack);
  audioTransceiver.direction = "sendrecv";
}

const answer = await pc.createAnswer();
```

See the README "Troubleshooting: Bidirectional WebRTC Audio" section for detailed explanation and debugging tips.

## CLI Reference

```
deno task server [options]
deno run --allow-net jsr:@marianmeres/signaling/server [options]

Options:
  --port, -p <number>   Port (default: 9090, auto-finds if taken)
  --host, -h <string>   Hostname (default: 0.0.0.0)
  --mount, -m <string>  Mount path (default: /signal)
  --debug, -d           Enable debug logging
  --help                Show help
```

## Exported Types

```ts
export type SignalType = "offer" | "answer" | "candidate";

export interface SignalMessage {
  from: string;
  type: SignalType;
  payload: unknown;
}

export type SSEEventType = "connected" | "peer-joined" | "peer-left" | "signal" | "error";

export interface SignalingOptions {
  mountPath?: string;
  maxRoomAge?: number;
  maxPeerAge?: number;
  cors?: boolean;
  debug?: boolean;
  examplePath?: string;       // Path to example directory to serve at /example
  heartbeatInterval?: number; // SSE heartbeat interval in ms (default: 15000, 0 to disable)
}
```

## Internal Behavior

### Room Lifecycle

- Rooms are created implicitly when first peer connects
- Rooms are cleaned up when empty AND older than `maxRoomAge`
- Cleanup is lazy (happens on next incoming request)

### Peer Lifecycle

- Peers join by opening SSE connection to `/room/[roomId]/[peerId]`
- Peers leave when SSE connection closes (browser closes, network error, etc.)
- Stale peers (no activity for `maxPeerAge`) are cleaned up lazily
- POST requests update peer's `lastActivity` timestamp
- Reconnecting with same peer ID closes old connection (no 409 error)

### Debug Logging

When `debug: true`, logs via `ctx.getLogger()?.debug()`:

- `[signaling] Peer joined: {peerId} in room: {roomId}`
- `[signaling] Peer left: {peerId} from room: {roomId}`
- `[signaling] Signal sent: {type} from {from} to {to} in room {roomId}`
- `[signaling] Room info requested: {roomId} ({count} peers)`
- `[signaling] Cleaned up stale peer: {peerId} in room: {roomId}`
- `[signaling] Cleaned up stale room: {roomId}`

## Testing Utilities

For testing purposes, these functions are exported:

```ts
import { _clearAllRooms, _getRooms } from "jsr:@marianmeres/signaling";

_clearAllRooms();  // Clears all rooms and closes all peer connections
_getRooms();       // Returns the internal rooms Map for inspection
```

## Limitations

- **Memory-only storage** - State is lost on server restart
- **Single instance** - No clustering/horizontal scaling support
- **Two peers optimized** - Works with N peers but designed for 1:1
- **No authentication** - Add your own auth middleware if needed
