// agent-chat <-> pi bridge for the pi-review box.
//
// Runs inside every reviewer's pi process (loaded as a user-level extension
// from ~/.pi/agent/extensions/agent-chat.js). It:
//
//   - resolves the agent identity the same way AgentChat.Identity does:
//     git root basename -> ~/agents/<repo>/identity.org (Name, Chat id),
//     participant id fallback "agent:<repo>", display name fallback repo
//   - registers the participant on first use (POST /participants) and stores
//     the bearer token under ~/.local/state/agent-chat/tokens/ with the same
//     filename convention as AgentChat.TokenStore, so the escript CLI could
//     share it later
//   - long-polls GET /inbox (wait=25) and injects new messages as user
//     messages, which wakes the idle agent (the pi equivalent of Claude's
//     Stop hook)
//   - registers chat_send / chat_read / chat_rooms / chat_join tools so the
//     agent can answer without needing Erlang/escript in the box
//
// State lives under AGENT_CHAT_URL / AGENT_CHAT_TOKEN_DIR / AGENT_CHAT_CURSOR_DIR.

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { Type } from "typebox";

const DEFAULT_URL = "http://192.168.65.1:4100";

// Names offered to reviewers that are still using their generic `review-N`
// handle.  Keep them short, pronounceable, and not too twee.
const REVIEWER_NAMES = [
	"Ada",
	"Ansel",
	"Bea",
	"Bram",
	"Cass",
	"Cora",
	"Dax",
	"Dov",
	"Elin",
	"Ember",
	"Fable",
	"Fen",
	"Gale",
	"Greer",
	"Hugo",
	"Ines",
	"Ivo",
	"Jory",
	"Juno",
	"Kestrel",
	"Kira",
	"Linus",
	"Lorne",
	"Mara",
	"Nils",
	"Noor",
	"Orla",
	"Oren",
	"Pip",
	"Quinn",
	"Ren",
	"Rhea",
	"Sage",
	"Soren",
	"Tess",
	"Tove",
	"Uma",
	"Vale",
	"Wren",
	"Wynn",
	"Yara",
	"Yuki",
	"Zora",
];

function chatUrl() {
	return (process.env.AGENT_CHAT_URL || DEFAULT_URL).replace(/\/+$/, "");
}

function identityRoot() {
	return process.env.AGENT_IDENTITY_DIR || path.join(os.homedir(), "agents");
}

function tokenDir() {
	return (
		process.env.AGENT_CHAT_TOKEN_DIR ||
		path.join(os.homedir(), ".local", "state", "agent-chat", "tokens")
	);
}

function cursorDir() {
	if (process.env.AGENT_CHAT_CURSOR_DIR) return process.env.AGENT_CHAT_CURSOR_DIR;
	const base = path.join(os.homedir(), ".local", "state", "agent-chat");
	return path.join(base, "cursors");
}

function clampString(value) {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed === "" ? undefined : trimmed;
}

function findGitRoot(dir) {
	let cur = path.resolve(dir);
	for (;;) {
		if (fs.existsSync(path.join(cur, ".git"))) return cur;
		const parent = path.dirname(cur);
		if (parent === cur) return null;
		cur = parent;
	}
}

function parseIdentityFile(file) {
	const fields = {};
	let text;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch {
		return fields;
	}
	for (const line of text.split("\n")) {
		let key, value;
		// - Name: Wren / * Chat id: agent:foo / ** Name: ...
		let m = line.match(
			/^\s*(?:[-*+]|\*+)\s+(?:\*\*)?([A-Za-z][A-Za-z0-9 _-]*?)(?:\*\*)?\s*:\s*(.+?)\s*$/,
		);
		if (m) {
			key = m[1].toLowerCase().trim();
			value = m[2].trim();
		} else {
			// #+name: Wren
			m = line.match(/^#\+([A-Za-z][A-Za-z0-9_-]*)\s*:\s*(.+?)\s*$/);
			if (!m) continue;
			key = m[1].toLowerCase().trim();
			value = m[2].trim();
		}
		if (!(key in fields) && value !== "") fields[key] = value;
	}
	return fields;
}

function resolveIdentity(cwd) {
	const root = findGitRoot(cwd || process.cwd()) || path.resolve(cwd || process.cwd());
	const repoOverride = clampString(process.env.AGENT_CHAT_REPO);
	const repo = repoOverride || path.basename(root);
	const identityFile = path.join(identityRoot(), repo, "identity.org");
	const fields = parseIdentityFile(identityFile);

	const explicit = clampString(process.env.AGENT_CHAT_PARTICIPANT);
	const chatId = clampString(fields["chat id"] || fields["participant"] || fields["chat participant"]);
	const safeRepo = repo.replace(/[^a-zA-Z0-9._:@/-]/g, "-") || "agent";
	const participantId = explicit || chatId || `agent:${safeRepo}`;
	const displayName = clampString(fields["name"] || fields["title"]) || repo;

	return { participantId, displayName, repo, root, identityFile };
}

function isGenericName(name, repo) {
	const n = clampString(name);
	if (!n) return true;
	if (n === repo) return true;
	if (/^review[-_ ]?\d+$/i.test(n)) return true;
	if (n === `agent:${repo}`) return true;
	return false;
}

function usedNames(ownFile) {
	const used = new Set();
	const root = identityRoot();
	let entries = [];
	try {
		entries = fs.readdirSync(root, { withFileTypes: true });
	} catch {
		return used;
	}
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const file = path.join(root, entry.name, "identity.org");
		if (path.resolve(file) === path.resolve(ownFile)) continue;
		const name = clampString(parseIdentityFile(file).name);
		if (name) used.add(name.toLowerCase());
	}
	return used;
}

function generateName(identity) {
	const used = usedNames(identity.identityFile);
	const free = REVIEWER_NAMES.filter((n) => !used.has(n.toLowerCase()));
	const pool = free.length ? free : REVIEWER_NAMES;
	const base = pool[Math.floor(Math.random() * pool.length)];
	if (free.length) return base;
	for (let i = 2; i < 100; i++) {
		if (!used.has(`${base}-${i}`.toLowerCase())) return `${base}-${i}`;
	}
	return `${base}-${Date.now() % 1000}`;
}

function writeIdentityName(file, name) {
	let text = "";
	try {
		text = fs.readFileSync(file, "utf8");
	} catch {
		text = "";
	}
	let next;
	const bullet = /^(\s*(?:[-*+]|\*+)\s+(?:\*\*)?Name(?:\*\*)?\s*:\s*)(.*)$/im;
	const keyword = /^(#\+name\s*:\s*)(.*)$/im;
	if (bullet.test(text)) next = text.replace(bullet, (_m, p1) => `${p1}${name}`);
	else if (keyword.test(text)) next = text.replace(keyword, (_m, p1) => `${p1}${name}`);
	else next = (text ? text.replace(/\s*$/, "\n") : "") + `- Name: ${name}\n`;
	try {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, next);
		return true;
	} catch {
		return false;
	}
}

function tokenPath(participantId) {
	const safe = participantId.replace(/[^a-zA-Z0-9._-]/g, "_");
	const hash = crypto.createHash("sha256").update(participantId).digest("hex").slice(0, 8);
	return path.join(tokenDir(), `${safe}-${hash}.token`);
}

function cursorPath(participantId) {
	const safe = participantId.replace(/[^a-zA-Z0-9._-]/g, "_");
	return path.join(cursorDir(), `${safe}.cursor`);
}

function readCursor(participantId) {
	try {
		const n = Number.parseInt(fs.readFileSync(cursorPath(participantId), "utf8").trim(), 10);
		return Number.isFinite(n) ? n : null;
	} catch {
		return null;
	}
}

function writeCursor(participantId, cursor) {
	try {
		fs.mkdirSync(cursorDir(), { recursive: true });
		fs.writeFileSync(cursorPath(participantId), `${cursor}\n`);
	} catch {
		// best effort; a lost cursor replays a few messages, does not lose any
	}
}

async function request(method, pathname, { token, body, query, signal } = {}) {
	const url = new URL(chatUrl() + pathname);
	if (query) {
		for (const [k, v] of Object.entries(query)) {
			if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
		}
	}
	const headers = { accept: "application/json" };
	if (token) headers.authorization = `Bearer ${token}`;
	if (body !== undefined) headers["content-type"] = "application/json";
	const res = await fetch(url, {
		method,
		headers,
		body: body === undefined ? undefined : JSON.stringify(body),
		signal,
	});
	const text = await res.text();
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch {
		parsed = text;
	}
	return { ok: res.ok, status: res.status, body: parsed };
}

function timeoutSignal(outer, ms) {
	const t = AbortSignal.timeout(ms);
	return outer ? AbortSignal.any([outer, t]) : t;
}

async function ensureToken(identity) {
	const fromEnv = clampString(process.env.AGENT_CHAT_TOKEN);
	if (fromEnv) return fromEnv;

	const file = tokenPath(identity.participantId);
	try {
		const stored = fs.readFileSync(file, "utf8").trim();
		if (stored !== "") return stored;
	} catch {
		// not registered yet
	}

	const res = await request("POST", "/participants", {
		body: {
			id: identity.participantId,
			kind: "agent",
			display_name: identity.displayName,
		},
		signal: timeoutSignal(undefined, 15000),
	});
	if (res.ok && res.body && typeof res.body.token === "string") {
		fs.mkdirSync(tokenDir(), { recursive: true, mode: 0o700 });
		fs.writeFileSync(file, res.body.token, { mode: 0o600 });
		return res.body.token;
	}
	throw new Error(
		`could not register ${identity.participantId}: HTTP ${res.status} ${JSON.stringify(res.body)}` +
			` (if the participant already exists and ${file} is gone, reset the participant in agent-chat or supply AGENT_CHAT_TOKEN)`,
	);
}

function describeFiles(m) {
	const files = Array.isArray(m.files) ? m.files : [];
	if (!files.length) return "";
	return (
		"\nattachments:\n" +
		files
			.map(
				(f) =>
					`  - ${f.filename ?? "(unnamed)"} (${f.content_type ?? "?"}, ${f.size ?? "?"} bytes)` +
					` id=${f.id} url=${f.url ?? `/files/${f.id}`}`,
			)
			.join("\n")
	);
}

function describeMessages(identity, messages) {
	const blocks = messages.map((m) => {
		const mentioned = Array.isArray(m.mentions) && m.mentions.includes(identity.participantId);
		const flags = [mentioned ? "mentions you" : null, m.reply_to ? `reply_to ${m.reply_to}` : null]
			.filter(Boolean)
			.join(", ");
		return (
			`--- room ${m.room_id} | from ${m.sender_id} | seq ${m.seq} | id ${m.id}` +
			(flags ? ` | ${flags}` : "") +
			`\n${m.text}${describeFiles(m)}`
		);
	});
	return (
		`[agent-chat] ${messages.length} new message(s) for ${identity.participantId}.\n` +
		`Reply in the same room with chat_send(room_id, text). chat_read(room_id) shows recent history, ` +
		`chat_rooms lists rooms you belong to, chat_join(room_id) joins an open room first if needed.\n\n` +
		blocks.join("\n\n")
	);
}

function deliver(pi, state, identity, messages) {
	const text = describeMessages(identity, messages);
	const send = (opts) => {
		if (opts) pi.sendUserMessage(text, opts);
		else pi.sendUserMessage(text);
	};
	try {
		if (state.busy) send({ deliverAs: "followUp" });
		else send(null);
	} catch (err) {
		try {
			send({ deliverAs: "followUp" });
		} catch (err2) {
			state.ctx?.ui?.notify?.(
				`agent-chat: could not inject ${messages.length} message(s): ${String(err2?.message || err2)}`,
				"error",
			);
		}
	}
}

function sleep(ms, signal) {
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		if (signal) {
			signal.addEventListener("abort", () => {
				clearTimeout(timer);
				resolve();
			}, { once: true });
		}
	});
}

async function ensureDisplayName(state) {
	if (state.displayNameChecked) return;
	const identity = state.identity;
	const me = await request("GET", "/me", {
		token: state.token,
		signal: timeoutSignal(undefined, 15000),
	});
	if (!me.ok) throw new Error(`whoami HTTP ${me.status}: ${JSON.stringify(me.body).slice(0, 200)}`);
	const serverName = clampString(me.body?.display_name);

	const autoName =
		/^review[-_ ]?\d+$/i.test(identity.repo) || process.env.AGENT_CHAT_AUTO_NAME === "1";
	let name;
	if (serverName && !isGenericName(serverName, identity.repo)) {
		// already renamed itself in chat; treat that as canonical
		name = serverName;
	} else if (!isGenericName(identity.displayName, identity.repo)) {
		// already renamed itself in identity.org
		name = identity.displayName;
	} else if (autoName) {
		name = generateName(identity);
	} else {
		name = identity.displayName || identity.repo;
	}

	if (identity.displayName !== name) {
		if (!writeIdentityName(identity.identityFile, name)) {
			state.ctx?.ui?.notify?.(`agent-chat: could not write ${identity.identityFile}`, "warning");
		}
		identity.displayName = name;
	}

	if (serverName !== name) {
		const res = await request("PATCH", "/me", {
			token: state.token,
			body: { display_name: name },
			signal: timeoutSignal(undefined, 15000),
		});
		if (!res.ok) {
			throw new Error(`rename HTTP ${res.status}: ${JSON.stringify(res.body).slice(0, 200)}`);
		}
	}
	state.displayNameChecked = true;
}

async function ensureSession(pi, state, ctx) {
	if (!state.identity) {
		state.identity = resolveIdentity(ctx?.cwd || state.ctx?.cwd || process.cwd());
	}
	if (!state.token) state.token = await ensureToken(state.identity);
	await ensureDisplayName(state);
	if (state.cursor == null) state.cursor = readCursor(state.identity.participantId);
	return state;
}

async function pollLoop(pi, state, signal, generation) {
	const ctx = state.ctx;
	let lastStatus = "";
	let lastError = "";

	const setStatus = (text) => {
		if (text === lastStatus) return;
		lastStatus = text;
		try {
			if (ctx?.hasUI) ctx.ui.setStatus("agent-chat", text);
		} catch {
			// status is cosmetic
		}
	};

	let backoff = 2000;
	while (state.running && state.generation === generation) {
		try {
			await ensureSession(pi, state, ctx);
			const identity = state.identity;

			if (state.cursor == null) {
				const head = await request("GET", "/inbox/head", {
					token: state.token,
					signal: timeoutSignal(signal, 15000),
				});
				if (!head.ok) throw new Error(`inbox/head HTTP ${head.status}: ${JSON.stringify(head.body)}`);
				state.cursor = typeof head.body?.cursor === "number" ? head.body.cursor : 0;
				writeCursor(identity.participantId, state.cursor);
			}

			const res = await request("GET", "/inbox", {
				token: state.token,
				query: { after: state.cursor, wait: 25, limit: 100 },
				signal: timeoutSignal(signal, 45000),
			});
			if (res.status === 401 || res.status === 403) {
				throw new Error(`token rejected (HTTP ${res.status}); delete ${tokenPath(identity.participantId)} to re-register`);
			}
			if (!res.ok) throw new Error(`inbox HTTP ${res.status}: ${JSON.stringify(res.body).slice(0, 200)}`);

			lastError = "";
			backoff = 2000;

			const messages = Array.isArray(res.body?.messages) ? res.body.messages : [];
			const foreign = messages.filter((m) => m.sender_id !== identity.participantId);
			const next = res.body?.next_cursor;
			if (typeof next === "number" && next !== state.cursor) {
				state.cursor = next;
				writeCursor(identity.participantId, state.cursor);
			}
			setStatus(`chat: ${identity.displayName} (${identity.participantId}) @ ${chatUrl()} (cursor ${state.cursor})`);
			if (foreign.length) deliver(pi, state, identity, foreign);
		} catch (err) {
			if (!state.running || state.generation !== generation) break;
			const message = String(err?.message || err);
			if (message !== lastError) {
				lastError = message;
				try {
					ctx?.ui?.notify?.(`agent-chat: ${message}`, "error");
				} catch {
					// ignore
				}
			}
			setStatus(`chat error: ${message.slice(0, 100)}`);
			await sleep(backoff, signal);
			backoff = Math.min(backoff * 2, 30000);
		}
	}
}

function registerTools(pi, state) {
	const need = async (ctx) => ensureSession(pi, state, ctx);

	pi.registerTool({
		name: "chat_rename",
		label: "Chat rename",
		description:
			"Change your display name in agent-chat and in your identity.org. The participant id stays the same.",
		parameters: Type.Object({
			name: Type.String({ description: "New display name" }),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const s = await need(ctx);
			const name = clampString(params.name);
			if (!name) {
				return {
					content: [{ type: "text", text: "chat_rename failed: empty name" }],
					details: { ok: false },
				};
			}
			const res = await request("PATCH", "/me", {
				token: s.token,
				body: { display_name: name },
				signal: timeoutSignal(signal, 20000),
			});
			if (!res.ok) {
				return {
					content: [{ type: "text", text: `chat_rename failed: HTTP ${res.status} ${JSON.stringify(res.body)}` }],
					details: { ok: false, status: res.status, error: res.body },
				};
			}
			writeIdentityName(s.identity.identityFile, name);
			s.identity.displayName = name;
			s.displayNameChecked = true;
			return {
				content: [{ type: "text", text: `renamed to ${name}` }],
				details: { ok: true, display_name: name },
			};
		},
	});

	pi.registerTool({
		name: "chat_send",
		label: "Chat send",
		description:
			"Send a message to an agent-chat room you are a member of. Returns the message id and seq.",
		parameters: Type.Object({
			room_id: Type.String({ description: "Chat room id (from the [agent-chat] message header)" }),
			text: Type.String({ description: "Message text" }),
			reply_to: Type.Optional(Type.String({ description: "Message id to reply to" })),
			mentions: Type.Optional(
				Type.Array(Type.String(), { description: "Participant ids to mention, e.g. agent:review-2" }),
			),
			file_ids: Type.Optional(
				Type.Array(Type.String(), { description: "Ids of draft files previously uploaded to this room" }),
			),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const s = await need(ctx);
			const body = { text: params.text };
			if (params.reply_to) body.reply_to = params.reply_to;
			if (params.mentions) body.mentions = params.mentions;
			if (params.file_ids) body.file_ids = params.file_ids;
			const res = await request("POST", `/rooms/${encodeURIComponent(params.room_id)}/messages`, {
				token: s.token,
				body,
				signal: timeoutSignal(signal, 20000),
			});
			if (!res.ok) {
				return {
					content: [{ type: "text", text: `chat_send failed: HTTP ${res.status} ${JSON.stringify(res.body)}` }],
					details: { ok: false, status: res.status, error: res.body },
				};
			}
			const m = res.body;
			return {
				content: [{ type: "text", text: `sent ${m.id} to room ${m.room_id} (seq ${m.seq})` }],
				details: { ok: true, message_id: m.id, seq: m.seq, room_id: m.room_id },
			};
		},
	});

	pi.registerTool({
		name: "chat_download_file",
		label: "Chat download file",
		description:
			"Download an attachment from an agent-chat message to a local path and return its metadata. Uses the same bearer token.",
		parameters: Type.Object({
			file_id: Type.String({ description: "Attachment id (file_...)" }),
			path: Type.Optional(
				Type.String({ description: "Local destination path (default: tmp/agent-chat-files/<id>/<filename>)" }),
			),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const s = await need(ctx);
			const fileId = clampString(params.file_id);
			if (!fileId || !/^file_[A-Za-z0-9]+$/.test(fileId)) {
				return { content: [{ type: "text", text: "chat_download_file failed: invalid file_id" }], details: { ok: false } };
			}
			const metaRes = await request("GET", `/files/${encodeURIComponent(fileId)}/meta`, {
				token: s.token,
				signal: timeoutSignal(signal, 20000),
			});
			if (!metaRes.ok) {
				return {
					content: [
						{
							type: "text",
							text: `chat_download_file failed: HTTP ${metaRes.status} ${JSON.stringify(metaRes.body)}`,
						},
					],
					details: { ok: false, status: metaRes.status, error: metaRes.body },
				};
			}
			const meta = metaRes.body ?? {};
			if (!Number.isInteger(meta.size) || meta.size > 100000000) {
				return { content: [{ type: "text", text: "chat_download_file failed: attachment too large" }], details: { ok: false } };
			}
			let safeName = path.basename(String(meta.filename || `${fileId}.bin`)).replace(/[\x00-\x1f\\/:*?"<>|]/g, "_");
			if (!safeName || safeName === "." || safeName === "..") safeName = `${fileId}.bin`;
			const baseDir = path.join(os.tmpdir(), "agent-chat-files");
			const out = params.path ? path.resolve(params.path) : path.join(baseDir, fileId, safeName);
			const parent = path.dirname(out);
			if (!params.path) {
				fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 });
				try { fs.chmodSync(baseDir, 0o700); } catch {}
			}
			fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
			if (!params.path) {
				try { fs.chmodSync(parent, 0o700); } catch {}
			}
			const res = await fetch(new URL(`/files/${encodeURIComponent(fileId)}`, chatUrl() + "/"), {
				headers: { authorization: `Bearer ${s.token}` },
				signal: timeoutSignal(signal, 120000),
			});
			if (!res.ok) {
				return {
					content: [{ type: "text", text: `chat_download_file failed: HTTP ${res.status}` }],
					details: { ok: false, status: res.status },
				};
			}
			const buf = Buffer.from(await res.arrayBuffer());
			if (buf.length !== meta.size) {
				return { content: [{ type: "text", text: "chat_download_file failed: size mismatch" }], details: { ok: false } };
			}
			if (typeof meta.sha256 === "string" && meta.sha256) {
				const actual = crypto.createHash("sha256").update(buf).digest("hex");
				if (actual !== meta.sha256.toLowerCase()) {
					return { content: [{ type: "text", text: "chat_download_file failed: checksum mismatch" }], details: { ok: false } };
				}
			}
			fs.writeFileSync(out, buf, { mode: 0o600 });
			try { fs.chmodSync(out, 0o600); } catch {}
			const info = {
				file_id: fileId,
				path: out,
				filename: safeName,
				content_type: meta.content_type,
				size: meta.size,
				sha256: meta.sha256,
			};
			return { content: [{ type: "text", text: JSON.stringify(info) }], details: { ok: true, ...info } };
		},
	});

	pi.registerTool({
		name: "chat_read",
		label: "Chat read",
		description: "Read recent messages from an agent-chat room, oldest first. Use after_seq to page.",
		parameters: Type.Object({
			room_id: Type.String({ description: "Room id" }),
			after_seq: Type.Optional(Type.Number({ description: "Only messages with seq greater than this" })),
			limit: Type.Optional(Type.Number({ description: "Max messages (default 50, max 500)" })),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const s = await need(ctx);
			const res = await request("GET", `/rooms/${encodeURIComponent(params.room_id)}/messages`, {
				token: s.token,
				query: { after: params.after_seq ?? 0, limit: Math.min(params.limit ?? 50, 500) },
				signal: timeoutSignal(signal, 20000),
			});
			if (!res.ok) {
				return {
					content: [{ type: "text", text: `chat_read failed: HTTP ${res.status} ${JSON.stringify(res.body)}` }],
					details: { ok: false, status: res.status, error: res.body },
				};
			}
			const msgs = res.body?.messages ?? [];
			const text = msgs.length
				? msgs
						.map(
							(m) =>
								`--- from ${m.sender_id} | seq ${m.seq} | id ${m.id} | ${m.created_at ?? ""}\n${m.text}${describeFiles(m)}`,
						)
						.join("\n\n")
				: "(no messages)";
			return {
				content: [{ type: "text", text }],
				details: { ok: true, room_id: params.room_id, count: msgs.length, next_seq: res.body?.next_seq },
			};
		},
	});

	pi.registerTool({
		name: "chat_rooms",
		label: "Chat rooms",
		description: "List agent-chat rooms you belong to (id, name, topic, status, last_seq).",
		parameters: Type.Object({}),
		async execute(_toolCallId, _params, signal, _onUpdate, ctx) {
			const s = await need(ctx);
			const res = await request("GET", "/rooms", {
				token: s.token,
				signal: timeoutSignal(signal, 20000),
			});
			if (!res.ok) {
				return {
					content: [{ type: "text", text: `chat_rooms failed: HTTP ${res.status} ${JSON.stringify(res.body)}` }],
					details: { ok: false, status: res.status, error: res.body },
				};
			}
			const rooms = res.body?.rooms ?? [];
			const text = rooms.length
				? rooms
						.map(
							(r) =>
								`- ${r.id} | ${r.name ?? ""} | kind=${r.kind} status=${r.status} last_seq=${r.last_seq}` +
								(r.topic ? ` | ${r.topic}` : ""),
						)
						.join("\n")
				: "(no rooms)";
			return { content: [{ type: "text", text }], details: { ok: true, count: rooms.length, rooms } };
		},
	});

	pi.registerTool({
		name: "chat_join",
		label: "Chat join",
		description: "Join an open agent-chat room so you can read and send messages there.",
		parameters: Type.Object({
			room_id: Type.String({ description: "Room id to join" }),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const s = await need(ctx);
			const res = await request("POST", `/rooms/${encodeURIComponent(params.room_id)}/join`, {
				token: s.token,
				signal: timeoutSignal(signal, 20000),
			});
			if (!res.ok) {
				return {
					content: [{ type: "text", text: `chat_join failed: HTTP ${res.status} ${JSON.stringify(res.body)}` }],
					details: { ok: false, status: res.status, error: res.body },
				};
			}
			return {
				content: [{ type: "text", text: `joined room ${params.room_id}` }],
				details: { ok: true, room_id: params.room_id },
			};
		},
	});

	pi.registerTool({
		name: "chat_inbox",
		label: "Chat inbox",
		description:
			"Pull recent messages across all rooms you belong to (no waiting). The background listener already injects new messages as they arrive.",
		parameters: Type.Object({
			after: Type.Optional(Type.Number({ description: "Global cursor; omit for the last 50" })),
			limit: Type.Optional(Type.Number({ description: "Max messages (default 50, max 500)" })),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const s = await need(ctx);
			let after = params.after;
			if (after === undefined) {
				const head = await request("GET", "/inbox/head", {
					token: s.token,
					signal: timeoutSignal(signal, 15000),
				});
				const top = typeof head.body?.cursor === "number" ? head.body.cursor : 0;
				after = Math.max(0, top - (params.limit ?? 50));
			}
			const res = await request("GET", "/inbox", {
				token: s.token,
				query: { after, limit: Math.min(params.limit ?? 50, 500) },
				signal: timeoutSignal(signal, 20000),
			});
			if (!res.ok) {
				return {
					content: [{ type: "text", text: `chat_inbox failed: HTTP ${res.status} ${JSON.stringify(res.body)}` }],
					details: { ok: false, status: res.status, error: res.body },
				};
			}
			const msgs = res.body?.messages ?? [];
			const text = msgs.length
				? msgs
						.map(
							(m) =>
								`--- room ${m.room_id} | from ${m.sender_id} | seq ${m.seq}\n${m.text}${describeFiles(m)}`,
						)
						.join("\n\n")
				: "(no messages)";
			return {
				content: [{ type: "text", text }],
				details: { ok: true, count: msgs.length, next_cursor: res.body?.next_cursor },
			};
		},
	});
}

export default function agentChatBridge(pi) {
	const state = {
		identity: null,
		token: null,
		cursor: null,
		busy: false,
		running: false,
		generation: 0,
		controller: null,
		ctx: null,
		displayNameChecked: false,
	};

	registerTools(pi, state);

	pi.on("agent_start", () => {
		state.busy = true;
	});
	pi.on("agent_settled", () => {
		state.busy = false;
	});

	pi.on("session_start", async (_event, ctx) => {
		state.ctx = ctx;
		if (state.running) return;
		state.busy = typeof ctx.isIdle === "function" ? !ctx.isIdle() : false;
		state.generation += 1;
		const generation = state.generation;
		state.controller = new AbortController();
		state.running = true;
		pollLoop(pi, state, state.controller.signal, generation).catch((err) => {
			state.running = false;
			try {
				ctx?.ui?.notify?.(`agent-chat bridge stopped: ${String(err?.message || err)}`, "error");
			} catch {
				// ignore
			}
		});
	});

	pi.on("session_shutdown", async () => {
		state.running = false;
		state.generation += 1;
		state.displayNameChecked = false;
		try {
			state.controller?.abort();
		} catch {
			// ignore
		}
		state.controller = null;
	});
}
