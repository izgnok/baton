import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MSG } from '@baton/shared/protocol.js';
import { createServerClient, signup } from './serverClient.js';
import { claudeAuthStatus } from './claudeAuth.js';

// 자체 점검: 창 없이 서버·클라이언트·승인 MCP 가 도는지 확인한다(claude 실행은 안 한다)
export async function smoke() {
  const out = {};
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rooms-smoke-'));
  let server;
  let smokeClient;
  let bridge;
  const step = async (name, fn) => {
    try { out[name] = { ok: true, ...(await fn()) }; } catch (e) { out[name] = { ok: false, error: e.message }; }
  };
  try {
    await step('server', async () => {
      const { startServer } = await import('../../server/src/index.js');
      server = await startServer({ port: 0, dataDir: path.join(tmp, 'data') });
      return { port: server.port };
    });
    const url = `http://localhost:${server?.port}`;
    let session;
    await step('signup', async () => {
      session = await signup(url, { email: 'smoke@x.com', password: 'password1', name: 'smoke' });
      return {};
    });
    await step('connect', async () => {
      smokeClient = createServerClient({ serverUrl: url, token: session.token });
      await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('TIMEOUT')), 5000);
        smokeClient.on('status', (s) => { if (s.connected) { clearTimeout(t); resolve(); } });
        if (smokeClient.connected) { clearTimeout(t); resolve(); }
      });
      return {};
    });
    await step('roomCreate', async () => ({ roomId: (await smokeClient.request(MSG.ROOM_CREATE, { name: '점검' })).id }));
    await step('claudeAuth', async () => {
      const s = await claudeAuthStatus();
      return { loggedIn: s.loggedIn, subscriptionType: s.subscriptionType ?? null, error: s.error };
    });
    await step('approveMcp', async () => {
      const { startApprovalBridge } = await import('./runner/approve.js');
      const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
      const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
      bridge = await startApprovalBridge({ askUser: async () => 'allow' });
      const { command, args, env } = JSON.parse(fs.readFileSync(bridge.mcpConfigPath, 'utf8')).mcpServers.rooms;
      const mcp = new Client({ name: 'smoke', version: '0' });
      await mcp.connect(new StdioClientTransport({ command, args, env: { ...process.env, ...env } }));
      try {
        const tools = (await mcp.listTools()).tools.map((t) => t.name);
        const call = JSON.parse((await mcp.callTool({ name: 'approve', arguments: { tool_name: 'Bash', input: { a: 1 } } })).content[0].text);
        return { hasApprove: tools.includes('approve'), hasGitRead: tools.includes('git_read'), allowWorks: call.behavior === 'allow' };
      } finally { await mcp.close(); }
    });
  } finally {
    smokeClient?.close();
    await bridge?.close().catch(() => {});
    await server?.close().catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  // claude 로그인 안 돼 있어도 점검 자체는 성공으로 본다(로그인 여부는 값으로 보고)
  const required = ['server', 'signup', 'connect', 'roomCreate', 'approveMcp'];
  const ok = required.every((k) => out[k]?.ok) && out.approveMcp?.hasApprove && out.approveMcp?.hasGitRead && out.approveMcp?.allowWorks;
  out.ok = !!ok;
  return out;
}
