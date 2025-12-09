#!/usr/bin/env -S deno run --allow-net --allow-read

/**
 * Standalone signaling server CLI
 *
 * Usage:
 *   deno run --allow-net --allow-read server.ts [options]
 *
 * Options:
 *   --port, -p      Port to listen on (default: 9090, auto-finds next available if taken)
 *   --host, -h      Host to bind to (default: 0.0.0.0)
 *   --mount, -m     Mount path for signaling routes (default: /signal)
 *   --debug, -d     Enable debug logging
 *   --no-example    Disable serving the example folder
 *   --help          Show this help message
 *
 * Examples:
 *   deno run --allow-net --allow-read server.ts
 *   deno run --allow-net --allow-read server.ts --port 3000
 *   deno run --allow-net --allow-read server.ts -p 3000 -d
 */

import { parseArgs } from "@std/cli/parse-args";
import { dirname, fromFileUrl, join } from "@std/path";
import { createSignaling } from "./signaling.ts";

interface ServerOptions {
	port: number;
	host: string;
	mount: string;
	debug: boolean;
	example: boolean;
}

function printHelp(): void {
	console.log(`
WebRTC Signaling Server

Usage:
  deno run --allow-net --allow-read server.ts [options]

Options:
  --port, -p <number>   Port to listen on (default: 9090)
                        Auto-finds next available port if taken
  --host, -h <string>   Host to bind to (default: 0.0.0.0)
  --mount, -m <string>  Mount path for signaling routes (default: /signal)
  --debug, -d           Enable debug logging
  --no-example          Disable serving the example folder at /example
  --help                Show this help message

Examples:
  deno run --allow-net --allow-read server.ts
  deno run --allow-net --allow-read server.ts --port 3000
  deno run --allow-net --allow-read server.ts -p 3000 -d

API Endpoints (with default mount path /signal):
  GET  /signal/room/[roomId]/[peerId]  - Open SSE connection for a peer
  POST /signal/room/[roomId]/[peerId]  - Send signal to another peer
  GET  /signal/room/[roomId]           - Get list of peers in a room
  GET  /signal/example/*               - Example files (if enabled)
`);
}

function parseOptions(): ServerOptions | null {
	const args = parseArgs(Deno.args, {
		string: ["port", "host", "mount"],
		boolean: ["debug", "help", "example"],
		negatable: ["example"],
		alias: {
			p: "port",
			h: "host",
			m: "mount",
			d: "debug",
		},
		default: {
			port: "9090",
			host: "0.0.0.0",
			mount: "/signal",
			debug: false,
			example: true,
		},
	});

	if (args.help) {
		printHelp();
		return null;
	}

	const port = parseInt(args.port as string, 10);
	if (isNaN(port) || port < 1 || port > 65535) {
		console.error(`Error: Invalid port number: ${args.port}`);
		Deno.exit(1);
	}

	let mount = args.mount as string;
	if (!mount.startsWith("/")) {
		mount = "/" + mount;
	}
	if (mount.endsWith("/") && mount.length > 1) {
		mount = mount.slice(0, -1);
	}

	return {
		port,
		host: args.host as string,
		mount,
		debug: args.debug as boolean,
		example: args.example as boolean,
	};
}

/**
 * Check if a port is available
 */
async function isPortAvailable(port: number, host: string): Promise<boolean> {
	try {
		const listener = Deno.listen({ port, hostname: host });
		listener.close();
		return true;
	} catch (e) {
		if (e instanceof Deno.errors.AddrInUse) {
			return false;
		}
		throw e;
	}
}

/**
 * Find the next available port starting from the given port
 */
async function findAvailablePort(
	startPort: number,
	host: string
): Promise<number> {
	let port = startPort;
	const maxAttempts = 100;

	for (let i = 0; i < maxAttempts; i++) {
		if (await isPortAvailable(port, host)) {
			return port;
		}
		port++;
	}

	throw new Error(
		`Could not find an available port after ${maxAttempts} attempts`
	);
}

async function main(): Promise<void> {
	const options = parseOptions();
	if (!options) {
		return; // Help was printed
	}

	// Find available port
	let port = options.port;
	if (!(await isPortAvailable(port, options.host))) {
		console.log(`Port ${port} is in use, searching for available port...`);
		port = await findAvailablePort(port, options.host);
	}

	// Create signaling server
	const examplePath = options.example
		? join(dirname(fromFileUrl(import.meta.url)), "..", "example")
		: undefined;

	const signaling = createSignaling({
		mountPath: options.mount,
		debug: options.debug,
		cors: true,
		examplePath,
	});

	// Start server
	Deno.serve(
		{
			port,
			hostname: options.host,
			onListen({ hostname, port }) {
				const exampleLine = options.example
					? `  Example:           http://${hostname}:${port}${options.mount}/example\n`
					: "";
				console.log(`
─────────────────────────────────────────────────────────
  WebRTC Signaling Server
─────────────────────────────────────────────────────────
  Server running at: http://${hostname}:${port}
  Mount path:        ${options.mount}
  Debug:             ${options.debug ? "enabled" : "disabled"}
${exampleLine}─────────────────────────────────────────────────────────
  Endpoints:
  GET  ${options.mount}/room/[roomId]/[peerId]  → SSE stream
  POST ${options.mount}/room/[roomId]/[peerId]  → Send signal
  GET  ${options.mount}/room/[roomId]           → List peers
─────────────────────────────────────────────────────────
`);
			},
		},
		signaling
	);
}

main();
