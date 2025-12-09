import {
	demino,
	type Demino,
	cors,
	createDeminoClog,
} from "@marianmeres/demino";
import { createClog } from "@marianmeres/clog";

/**
 * Signal message types for WebRTC signaling
 */
export type SignalType = "offer" | "answer" | "candidate";

/**
 * A signal message sent between peers
 */
export interface SignalMessage {
	from: string;
	type: SignalType;
	payload: unknown;
}

/**
 * SSE event types sent to clients
 */
export type SSEEventType =
	| "connected"
	| "peer-joined"
	| "peer-left"
	| "signal"
	| "error";

/**
 * Peer connection state
 */
interface PeerConnection {
	peerId: string;
	controller: ReadableStreamDefaultController<Uint8Array>;
	lastActivity: number;
}

/**
 * Room state
 */
interface Room {
	peers: Map<string, PeerConnection>;
	createdAt: number;
}

/**
 * Debug logger function type
 */
type DebugLogger = (message: string) => void;

/**
 * Options for the signaling middleware
 */
export interface SignalingOptions {
	/**
	 * Mount path for the signaling routes (default: "/signal")
	 */
	mountPath?: string;

	/**
	 * Maximum age in ms before a room is considered stale and can be cleaned up (default: 5 minutes)
	 */
	maxRoomAge?: number;

	/**
	 * Maximum age in ms before a peer is considered stale (default: 2 minutes)
	 */
	maxPeerAge?: number;

	/**
	 * Enable CORS (default: true)
	 */
	cors?: boolean;

	/**
	 * Enable debug logging via demino's native logger (default: false)
	 */
	debug?: boolean;

	/**
	 * Path to the example directory to serve at /example (default: undefined = disabled)
	 */
	examplePath?: string;

	/**
	 * SSE heartbeat interval in ms (default: 15000 = 15 seconds)
	 * Set to 0 to disable heartbeat
	 */
	heartbeatInterval?: number;
}

type ResolvedOptions = Required<Omit<SignalingOptions, "examplePath">> &
	Pick<SignalingOptions, "examplePath">;

const DEFAULT_OPTIONS: ResolvedOptions = {
	mountPath: "/signal",
	maxRoomAge: 5 * 60 * 1000, // 5 minutes
	maxPeerAge: 2 * 60 * 1000, // 2 minutes
	cors: true,
	debug: false,
	heartbeatInterval: 15_000, // 15 seconds
};

/**
 * In-memory storage for rooms and peers
 */
const rooms = new Map<string, Room>();

/**
 * Text encoder for SSE messages
 */
const encoder = new TextEncoder();

/**
 * Format an SSE message
 */
function formatSSE(event: SSEEventType, data: unknown): Uint8Array {
	return encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

/**
 * Lazy cleanup of stale rooms and peers
 */
function cleanup(options: ResolvedOptions, log?: DebugLogger): void {
	const now = Date.now();

	for (const [roomId, room] of rooms) {
		// Clean up stale peers
		for (const [peerId, peer] of room.peers) {
			if (now - peer.lastActivity > options.maxPeerAge) {
				try {
					peer.controller.close();
				} catch {
					// Controller might already be closed
				}
				room.peers.delete(peerId);
				log?.(`Cleaned up stale peer: ${peerId} in room: ${roomId}`);
			}
		}

		// Clean up empty or stale rooms
		if (
			room.peers.size === 0 &&
			now - room.createdAt > options.maxRoomAge
		) {
			rooms.delete(roomId);
			log?.(`Cleaned up stale room: ${roomId}`);
		}
	}
}

/**
 * Get or create a room
 */
function getOrCreateRoom(roomId: string): Room {
	let room = rooms.get(roomId);
	if (!room) {
		room = {
			peers: new Map(),
			createdAt: Date.now(),
		};
		rooms.set(roomId, room);
	}
	return room;
}

/**
 * Notify all peers in a room about an event (except the sender)
 */
function notifyPeers(
	room: Room,
	event: SSEEventType,
	data: unknown,
	excludePeerId?: string
): void {
	for (const [peerId, peer] of room.peers) {
		if (peerId !== excludePeerId) {
			try {
				peer.controller.enqueue(formatSSE(event, data));
			} catch {
				// Peer might be disconnected
			}
		}
	}
}

/**
 * Creates a signaling server middleware for WebRTC signaling.
 *
 * Provides endpoints:
 * - GET /room/[roomId]/[peerId] - SSE stream for receiving signals
 * - POST /room/[roomId]/[peerId] - Send a signal to another peer
 * - GET /room/[roomId] - Get list of peers in a room
 * - GET /example/* - Static example files (if examplePath provided)
 *
 * @example
 * ```ts
 * import { demino } from "@marianmeres/demino";
 * import { createSignaling } from "@marianmeres/signaling";
 *
 * const app = demino();
 * const signaling = createSignaling({ debug: true });
 *
 * // Mount the signaling middleware
 * Deno.serve(deminoCompose([app, signaling]));
 * ```
 */
export function createSignaling(options: SignalingOptions = {}): Demino {
	const opts: ResolvedOptions = { ...DEFAULT_OPTIONS, ...options };

	const app = demino(opts.mountPath, undefined, {
		// with access logging
		// logger: createDeminoClog("signaling", { color: "tomato" }),
		// without access logging
		logger: createClog("signaling", { color: "tomato" }),
	});

	// Enable CORS if requested
	if (opts.cors) {
		app.use(cors());

		// Handle preflight requests (cors middleware adds headers)
		app.options("/room/[roomId]/[peerId]", () => undefined);
	}

	// Serve example directory if path provided
	if (opts.examplePath) {
		app.static("/example", opts.examplePath);
	}

	/**
	 * GET /room/[roomId]/[peerId] - SSE stream for receiving signals
	 *
	 * Opens an SSE connection for the peer. The peer will receive:
	 * - "connected" event when successfully connected
	 * - "peer-joined" event when another peer joins the room
	 * - "peer-left" event when another peer leaves
	 * - "signal" event when receiving an offer/answer/candidate
	 */
	app.get("/room/[roomId]/[peerId]", (_req, _info, ctx) => {
		const { roomId, peerId } = ctx.params;

		// Create debug logger from context (capture for use in SSE callbacks)
		const log: DebugLogger | undefined = opts.debug
			? (msg: string) => ctx.getLogger()?.debug?.(msg)
			: undefined;

		// Lazy cleanup on each request
		cleanup(opts, log);

		const room = getOrCreateRoom(roomId);

		// If peer already exists, close old connection (allows reconnection)
		const existingPeer = room.peers.get(peerId);
		if (existingPeer) {
			log?.(`Peer reconnecting: ${peerId} in room: ${roomId}`);
			try {
				existingPeer.controller.close();
			} catch {
				// Controller might already be closed
			}
			room.peers.delete(peerId);
		}

		// Get list of existing peers before adding the new one
		const existingPeers = Array.from(room.peers.keys());

		// Create SSE stream
		let heartbeatTimer: number | undefined;

		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				// Store the peer connection
				const peerConnection: PeerConnection = {
					peerId,
					controller,
					lastActivity: Date.now(),
				};
				room.peers.set(peerId, peerConnection);

				log?.(`(${roomId}) Peer joined: "${peerId}"`);

				// Send connected event with list of existing peers
				controller.enqueue(
					formatSSE("connected", {
						peerId,
						roomId,
						peers: existingPeers,
					})
				);

				// Notify other peers about the new peer
				notifyPeers(room, "peer-joined", { peerId }, peerId);

				// Start heartbeat to keep connection alive
				if (opts.heartbeatInterval > 0) {
					heartbeatTimer = setInterval(() => {
						try {
							// SSE comment line (starts with :) keeps connection alive
							controller.enqueue(encoder.encode(":ping\n\n"));
							// Update last activity
							peerConnection.lastActivity = Date.now();
						} catch {
							// Controller closed, stop heartbeat
							clearInterval(heartbeatTimer);
						}
					}, opts.heartbeatInterval);
				}
			},

			cancel() {
				// Stop heartbeat
				if (heartbeatTimer) {
					clearInterval(heartbeatTimer);
				}

				// Peer disconnected
				const peer = room.peers.get(peerId);
				if (peer) {
					room.peers.delete(peerId);

					log?.(`(${roomId}) Peer left: "${peerId}"`);

					// Notify other peers
					notifyPeers(room, "peer-left", { peerId });
				}
			},
		});

		const headers: Record<string, string> = {
			"Content-Type": "text/event-stream",
			"Cache-Control": "no-cache",
			Connection: "keep-alive",
		};

		// Add CORS headers for SSE (middleware can't modify raw Response)
		if (opts.cors) {
			headers["Access-Control-Allow-Origin"] = "*";
		}

		return new Response(stream, { headers });
	});

	/**
	 * POST /room/[roomId]/[peerId] - Send a signal to another peer
	 *
	 * Body: { to: string, type: "offer" | "answer" | "candidate", payload: any }
	 *
	 * The signal will be forwarded to the target peer via their SSE connection.
	 */
	app.post("/room/[roomId]/[peerId]", async (req, _info, ctx) => {
		const { roomId, peerId } = ctx.params;

		// Create debug logger from context
		const log: DebugLogger | undefined = opts.debug
			? (msg: string) => ctx.getLogger()?.debug?.(msg)
			: undefined;

		// Lazy cleanup on each request
		cleanup(opts, log);

		const room = rooms.get(roomId);
		if (!room) {
			ctx.status = 404;
			return { error: "Room not found" };
		}

		// Verify sender exists
		const sender = room.peers.get(peerId);
		if (!sender) {
			ctx.status = 404;
			return {
				error: "Sender peer not found. Open SSE connection first.",
			};
		}

		// Update sender's last activity
		sender.lastActivity = Date.now();

		// Parse body
		let body: { to: string; type: SignalType; payload: unknown };
		try {
			body = await req.json();
		} catch {
			ctx.status = 400;
			return { error: "Invalid JSON body" };
		}

		// Validate body
		if (!body.to || typeof body.to !== "string") {
			ctx.status = 400;
			return { error: "Missing or invalid 'to' field" };
		}

		const known = ["offer", "answer", "candidate"];
		if (!known.includes(body.type)) {
			ctx.status = 400;
			return {
				error: `Invalid signal type. Must be one of: ${known.join(
					", "
				)}`,
			};
		}

		if (body.payload === undefined) {
			ctx.status = 400;
			return { error: "Missing 'payload' field" };
		}

		// Find target peer
		const target = room.peers.get(body.to);
		if (!target) {
			ctx.status = 404;
			return { error: "Target peer not found" };
		}

		// Send signal to target
		const signal: SignalMessage = {
			from: peerId,
			type: body.type,
			payload: body.payload,
		};

		try {
			target.controller.enqueue(formatSSE("signal", signal));
		} catch {
			ctx.status = 500;
			return { error: "Failed to send signal to target peer" };
		}

		log?.(
			`(${roomId}) Signal "${body.type}": "${peerId}" --> "${body.to}"`
		);

		return { ok: true };
	});

	/**
	 * GET /room/[roomId] - Get room info (list of peers)
	 */
	app.get("/room/[roomId]", (_req, _info, ctx) => {
		const { roomId } = ctx.params;

		// Create debug logger from context
		const log: DebugLogger | undefined = opts.debug
			? (msg: string) => ctx.getLogger()?.debug?.(msg)
			: undefined;

		// Lazy cleanup on each request
		cleanup(opts, log);

		const room = rooms.get(roomId);
		if (!room) {
			return { roomId, peers: [] };
		}

		log?.(`Room info requested: "${roomId}" (${room.peers.size} peers)`);

		return {
			roomId,
			peers: Array.from(room.peers.keys()),
		};
	});

	return app;
}

/**
 * For testing: clear all rooms
 */
export function _clearAllRooms(): void {
	for (const room of rooms.values()) {
		for (const peer of room.peers.values()) {
			try {
				peer.controller.close();
			} catch {
				// Ignore
			}
		}
	}
	rooms.clear();
}

/**
 * For testing: get rooms map
 */
export function _getRooms(): Map<string, Room> {
	return rooms;
}
