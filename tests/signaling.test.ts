import { assertEquals, assertExists } from "@std/assert";
import { createSignaling, _clearAllRooms, _getRooms } from "../src/signaling.ts";

const TEST_PORT = 9876;
const BASE_URL = `http://localhost:${TEST_PORT}/signal`;

/**
 * Helper to parse SSE events from a response stream
 */
async function* parseSSE(
	response: Response
): AsyncGenerator<{ event: string; data: unknown }> {
	const reader = response.body!.getReader();
	const decoder = new TextDecoder();
	let buffer = "";

	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;

			buffer += decoder.decode(value, { stream: true });
			const lines = buffer.split("\n");
			buffer = lines.pop() || "";

			let event = "";
			let data = "";

			for (const line of lines) {
				if (line.startsWith("event: ")) {
					event = line.slice(7);
				} else if (line.startsWith("data: ")) {
					data = line.slice(6);
				} else if (line === "" && event && data) {
					yield { event, data: JSON.parse(data) };
					event = "";
					data = "";
				}
			}
		}
	} finally {
		reader.releaseLock();
	}
}

/**
 * Helper to collect N SSE events with timeout
 */
async function collectSSEEvents(
	response: Response,
	count: number,
	timeoutMs = 5000
): Promise<{ event: string; data: unknown }[]> {
	const events: { event: string; data: unknown }[] = [];
	const generator = parseSSE(response);

	const timeout = new Promise<never>((_, reject) =>
		setTimeout(() => reject(new Error("Timeout waiting for SSE events")), timeoutMs)
	);

	try {
		for (let i = 0; i < count; i++) {
			const result = await Promise.race([generator.next(), timeout]);
			if ((result as IteratorResult<{ event: string; data: unknown }>).done) break;
			events.push((result as IteratorResult<{ event: string; data: unknown }>).value);
		}
	} catch (e) {
		// Timeout or other error - return what we have
		if (!(e instanceof Error && e.message.includes("Timeout"))) {
			throw e;
		}
	}

	return events;
}

Deno.test({
	name: "signaling",
	sanitizeResources: false,
	sanitizeOps: false,
	async fn(t) {
		// Start test server
		const signaling = createSignaling({ mountPath: "/signal", debug: false });
		const server = Deno.serve({ port: TEST_PORT, hostname: "localhost" }, signaling);

		// Clean up before each test
		_clearAllRooms();

		await t.step("GET /roomId returns empty peers for non-existent room", async () => {
			const response = await fetch(`${BASE_URL}/test-room`);
			const data = await response.json();

			assertEquals(response.status, 200);
			assertEquals(data.roomId, "test-room");
			assertEquals(data.peers, []);
		});

		await t.step("SSE connection establishes and receives connected event", async () => {
			_clearAllRooms();

			const controller = new AbortController();
			const response = await fetch(`${BASE_URL}/room1/alice`, {
				signal: controller.signal,
			});

			assertEquals(response.status, 200);
			assertEquals(response.headers.get("content-type"), "text/event-stream");

			const events = await collectSSEEvents(response, 1);
			controller.abort();

			assertEquals(events.length, 1);
			assertEquals(events[0].event, "connected");
			assertEquals((events[0].data as { peerId: string }).peerId, "alice");
			assertEquals((events[0].data as { roomId: string }).roomId, "room1");
			assertEquals((events[0].data as { peers: string[] }).peers, []);
		});

		await t.step("second peer sees first peer in connected event", async () => {
			_clearAllRooms();

			// First peer connects
			const controller1 = new AbortController();
			const response1 = await fetch(`${BASE_URL}/room2/alice`, {
				signal: controller1.signal,
			});
			await collectSSEEvents(response1, 1);

			// Second peer connects
			const controller2 = new AbortController();
			const response2 = await fetch(`${BASE_URL}/room2/bob`, {
				signal: controller2.signal,
			});

			const events = await collectSSEEvents(response2, 1);
			controller1.abort();
			controller2.abort();

			assertEquals(events.length, 1);
			assertEquals(events[0].event, "connected");
			assertEquals((events[0].data as { peers: string[] }).peers, ["alice"]);
		});

		await t.step("duplicate peer ID returns 409 conflict", async () => {
			_clearAllRooms();

			// First peer connects
			const controller1 = new AbortController();
			const response1 = await fetch(`${BASE_URL}/room3/alice`, {
				signal: controller1.signal,
			});
			await collectSSEEvents(response1, 1);

			// Try to connect with same peer ID
			const response2 = await fetch(`${BASE_URL}/room3/alice`);
			const data = await response2.json();

			controller1.abort();

			assertEquals(response2.status, 409);
			assertExists(data.error);
		});

		await t.step("POST signal forwards to target peer", async () => {
			_clearAllRooms();

			// Alice connects
			const controller1 = new AbortController();
			const response1 = await fetch(`${BASE_URL}/room4/alice`, {
				signal: controller1.signal,
			});
			await collectSSEEvents(response1, 1);

			// Bob connects
			const controller2 = new AbortController();
			const response2 = await fetch(`${BASE_URL}/room4/bob`, {
				signal: controller2.signal,
			});
			await collectSSEEvents(response2, 1);

			// Alice sends offer to Bob
			const signalResponse = await fetch(`${BASE_URL}/room4/alice`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					to: "bob",
					type: "offer",
					payload: { sdp: "test-sdp" },
				}),
			});

			const signalData = await signalResponse.json();

			controller1.abort();
			controller2.abort();

			assertEquals(signalResponse.status, 200);
			assertEquals(signalData.ok, true);
		});

		await t.step("POST signal to non-existent peer returns 404", async () => {
			_clearAllRooms();

			// Alice connects
			const controller = new AbortController();
			const response = await fetch(`${BASE_URL}/room5/alice`, {
				signal: controller.signal,
			});
			await collectSSEEvents(response, 1);

			// Alice tries to send to non-existent Bob
			const signalResponse = await fetch(`${BASE_URL}/room5/alice`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					to: "bob",
					type: "offer",
					payload: { sdp: "test-sdp" },
				}),
			});

			const data = await signalResponse.json();

			controller.abort();

			assertEquals(signalResponse.status, 404);
			assertExists(data.error);
		});

		await t.step("POST without SSE connection returns 404", async () => {
			_clearAllRooms();

			const response = await fetch(`${BASE_URL}/room6/alice`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					to: "bob",
					type: "offer",
					payload: { sdp: "test-sdp" },
				}),
			});

			const data = await response.json();

			assertEquals(response.status, 404);
			assertExists(data.error);
		});

		await t.step("POST with invalid signal type returns 400", async () => {
			_clearAllRooms();

			// Alice connects
			const controller = new AbortController();
			const response = await fetch(`${BASE_URL}/room7/alice`, {
				signal: controller.signal,
			});
			await collectSSEEvents(response, 1);

			// Alice sends invalid signal type
			const signalResponse = await fetch(`${BASE_URL}/room7/alice`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					to: "bob",
					type: "invalid-type",
					payload: {},
				}),
			});

			const data = await signalResponse.json();

			controller.abort();

			assertEquals(signalResponse.status, 400);
			assertExists(data.error);
		});

		await t.step("GET /roomId shows connected peers", async () => {
			_clearAllRooms();

			// Connect two peers
			const controller1 = new AbortController();
			const controller2 = new AbortController();

			const response1 = await fetch(`${BASE_URL}/room8/alice`, {
				signal: controller1.signal,
			});
			await collectSSEEvents(response1, 1);

			const response2 = await fetch(`${BASE_URL}/room8/bob`, {
				signal: controller2.signal,
			});
			await collectSSEEvents(response2, 1);

			// Check room info
			const roomResponse = await fetch(`${BASE_URL}/room8`);
			const roomData = await roomResponse.json();

			controller1.abort();
			controller2.abort();

			assertEquals(roomResponse.status, 200);
			assertEquals(roomData.roomId, "room8");
			assertEquals(roomData.peers.sort(), ["alice", "bob"]);
		});

		// Shutdown server
		await server.shutdown();
	},
});
