import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as crypto from 'crypto';
import type { AgentState } from './types.js';

// ── 設定常數 ──────────────────────────────────────────────────────
const DEFAULT_GATEWAY_PORT = 18789;
const RECONNECT_MIN_MS = 1000;
const RECONNECT_MAX_MS = 30000;
const OPENCLAW_DIR = path.join(os.homedir(), '.openclaw');
const OPENCLAW_CONFIG_PATH = path.join(OPENCLAW_DIR, 'openclaw.json');
const OPENCLAW_DEVICE_PATH = path.join(OPENCLAW_DIR, 'identity', 'device.json');
const OPENCLAW_DEVICE_AUTH_PATH = path.join(OPENCLAW_DIR, 'identity', 'device-auth.json');

// ── 型別定義 ──────────────────────────────────────────────────────

/** OpenClaw Gateway 設定檔結構（僅讀取必要欄位） */
interface OpenClawConfig {
    gateway?: {
        port?: number;
        auth?: {
            mode?: string;
            token?: string;
        };
    };
}

/** WebSocket 收到的訊息格式 */
interface GatewayMessage {
    type: 'event' | 'res' | 'req';
    id?: string;
    event?: string;
    method?: string;
    ok?: boolean;
    payload?: Record<string, unknown>;
    error?: string;
    seq?: number;
    stateVersion?: number;
}

/** Agent 活動狀態 */
type AgentActivity = 'idle' | 'thinking' | 'coding' | 'error';

export class OpenClawAdapter {
    private ws: WebSocket | null = null;
    private lastActivity: AgentActivity = 'idle';
    private reconnectDelay = RECONNECT_MIN_MS;
    private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    private stopped = false;
    private gatewayPort: number = DEFAULT_GATEWAY_PORT;
    private gatewayToken: string | null = null;
    private requestIdCounter = 0;
    // 裝置認證欄位
    private deviceId: string | null = null;
    private privateKey: crypto.KeyObject | null = null;
    private publicKeyBase64url: string | null = null;
    private deviceToken: string | null = null;

    constructor(
        private agentId: number,
        private agents: Map<number, AgentState>,
        private webview: vscode.Webview | undefined,
    ) {
        this.loadConfig();
    }

    // ── 公開方法 ──────────────────────────────────────────────────

    /** 啟動 WebSocket 連線 */
    public start(): void {
        if (this.ws) return;
        this.stopped = false;
        console.log(`[OpenClawAdapter] 啟動 WebSocket 連線（agent ${this.agentId}）→ ws://127.0.0.1:${this.gatewayPort}`);
        this.connect();
    }

    /** 停止 WebSocket 連線與重連 */
    public stop(): void {
        this.stopped = true;
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        if (this.ws) {
            this.ws.close();
            this.ws = null;
        }
        console.log(`[OpenClawAdapter] 已停止（agent ${this.agentId}）`);
    }

    // ── 設定讀取 ──────────────────────────────────────────────────

    /** 從 ~/.openclaw/ 讀取 Gateway 設定與裝置憑證 */
    private loadConfig(): void {
        try {
            // 1. 讀取 Gateway 設定
            if (fs.existsSync(OPENCLAW_CONFIG_PATH)) {
                const raw = fs.readFileSync(OPENCLAW_CONFIG_PATH, 'utf-8');
                const config: OpenClawConfig = JSON.parse(raw);
                this.gatewayPort = config.gateway?.port ?? DEFAULT_GATEWAY_PORT;
                this.gatewayToken = config.gateway?.auth?.token ?? null;
                console.log(`[OpenClawAdapter] Gateway 設定：port=${this.gatewayPort}`);
            }

            // 2. 讀取裝置身份（Ed25519 金鑰對）
            if (fs.existsSync(OPENCLAW_DEVICE_PATH)) {
                const deviceRaw = fs.readFileSync(OPENCLAW_DEVICE_PATH, 'utf-8');
                const device = JSON.parse(deviceRaw) as {
                    deviceId: string;
                    publicKeyPem: string;
                    privateKeyPem: string;
                };
                this.deviceId = device.deviceId;
                this.privateKey = crypto.createPrivateKey(device.privateKeyPem);
                // 從 PEM 提取原始 public key 並轉換為 base64url
                const pubKeyObj = crypto.createPublicKey(device.publicKeyPem);
                const rawPub = pubKeyObj.export({ type: 'spki', format: 'der' });
                // Ed25519 SPKI 格式：前 12 bytes 是 header，後 32 bytes 是 key
                const keyBytes = rawPub.subarray(12);
                this.publicKeyBase64url = keyBytes.toString('base64url');
                console.log(`[OpenClawAdapter] 裝置身份已載入：${this.deviceId.slice(0, 8)}...`);
            }

            // 3. 讀取裝置認證 token（已配對後的 token）
            if (fs.existsSync(OPENCLAW_DEVICE_AUTH_PATH)) {
                const authRaw = fs.readFileSync(OPENCLAW_DEVICE_AUTH_PATH, 'utf-8');
                const authData = JSON.parse(authRaw) as {
                    tokens?: { operator?: { token: string } };
                };
                this.deviceToken = authData.tokens?.operator?.token ?? null;
                console.log(`[OpenClawAdapter] 裝置 token 已載入：${this.deviceToken ? '✓' : '✗'}`);
            }
        } catch (err) {
            console.error(`[OpenClawAdapter] 讀取設定檔失敗：`, err);
        }
    }

    // ── WebSocket 連線管理 ────────────────────────────────────────

    /** 建立 WebSocket 連線 */
    private connect(): void {
        if (this.stopped) return;

        const url = `ws://127.0.0.1:${this.gatewayPort}`;
        console.log(`[OpenClawAdapter] 正在連線 ${url}...`);

        try {
            this.ws = new WebSocket(url);
        } catch (err) {
            console.error(`[OpenClawAdapter] WebSocket 建立失敗：`, err);
            this.scheduleReconnect();
            return;
        }

        this.ws.onopen = () => {
            console.log(`[OpenClawAdapter] WebSocket 已連線`);
            this.reconnectDelay = RECONNECT_MIN_MS;
            // 等待 connect.challenge 事件（Gateway 會主動發送）
        };

        this.ws.onmessage = (event: MessageEvent) => {
            this.handleMessage(event);
        };

        this.ws.onerror = (event: Event) => {
            console.error(`[OpenClawAdapter] WebSocket 錯誤：`, event);
        };

        this.ws.onclose = () => {
            console.log(`[OpenClawAdapter] WebSocket 已斷線`);
            this.ws = null;
            if (!this.stopped) {
                this.updateActivity('error');
                this.scheduleReconnect();
            }
        };
    }

    /** 指數退避重連 */
    private scheduleReconnect(): void {
        if (this.stopped || this.reconnectTimer) return;
        console.log(`[OpenClawAdapter] ${this.reconnectDelay}ms 後重連...`);
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            this.connect();
        }, this.reconnectDelay);
        this.reconnectDelay = Math.min(this.reconnectDelay * 2, RECONNECT_MAX_MS);
    }

    // ── 訊息處理 ──────────────────────────────────────────────────

    /** 處理 Gateway WebSocket 訊息 */
    private handleMessage(event: MessageEvent): void {
        let msg: GatewayMessage;
        try {
            const data = typeof event.data === 'string' ? event.data : String(event.data);
            msg = JSON.parse(data);
        } catch {
            console.warn(`[OpenClawAdapter] 無法解析訊息:`, event.data);
            return;
        }

        switch (msg.type) {
            case 'event':
                this.handleEvent(msg);
                break;
            case 'res':
                this.handleResponse(msg);
                break;
            default:
                // 忽略其他型別
                break;
        }
    }

    /** 處理 Gateway 事件 */
    private handleEvent(msg: GatewayMessage): void {
        const eventName = msg.event ?? '';

        // Handshake：收到 connect.challenge → 發送 connect 請求
        if (eventName === 'connect.challenge') {
            console.log(`[OpenClawAdapter] 收到 connect.challenge，正在認證...`);
            this.sendConnectRequest(msg.payload);
            return;
        }

        // 根據事件名稱判斷 agent 活動狀態
        this.mapEventToActivity(eventName, msg.payload);
    }

    /** 處理 Gateway 回應 */
    private handleResponse(msg: GatewayMessage): void {
        if (msg.ok && msg.payload) {
            const payloadType = msg.payload['type'] as string | undefined;
            if (payloadType === 'hello-ok') {
                console.log(`[OpenClawAdapter] 認證成功（protocol: ${msg.payload['protocol']}）`);
                // 連線成功，設定為 idle 狀態
                this.updateActivity('idle');
                return;
            }
        }

        if (!msg.ok) {
            console.error(`[OpenClawAdapter] 請求失敗：`, msg.error);
        }
    }

    // ── Handshake ─────────────────────────────────────────────────

    /** 發送 connect 請求進行認證（含 Ed25519 裝置簽名） */
    private sendConnectRequest(challengePayload?: Record<string, unknown>): void {
        if (!this.ws) return;

        const nonce = (challengePayload?.['nonce'] as string) ?? '';
        const signedAtMs = Date.now();
        const clientId = 'cli';
        const clientMode = 'cli';
        const role = 'operator';
        const scopes = ['operator.read'];
        const platform = process.platform;
        const deviceFamily = '';

        // 建構裝置認證物件
        let deviceObj: Record<string, unknown> = {};
        if (this.deviceId && this.privateKey && this.publicKeyBase64url) {
            // OpenClaw v3 簽名 payload 格式：各欄位以 | 分隔
            const signPayload = [
                'v3',
                this.deviceId,
                clientId,
                clientMode,
                role,
                scopes.join(','),
                String(signedAtMs),
                this.deviceToken ?? '',
                nonce,
                platform,
                deviceFamily,
            ].join('|');

            const signature = crypto.sign(null, Buffer.from(signPayload, 'utf8'), this.privateKey);
            deviceObj = {
                id: this.deviceId,
                publicKey: this.publicKeyBase64url,
                signature: signature.toString('base64url'),
                signedAt: signedAtMs,
                nonce,
            };
        }

        // 認證方式：優先使用 deviceToken，其次 gatewayToken
        const authObj: Record<string, unknown> = {};
        if (this.deviceToken) {
            authObj['deviceToken'] = this.deviceToken;
        } else if (this.gatewayToken) {
            authObj['token'] = this.gatewayToken;
        }

        const connectReq = {
            type: 'req',
            id: `pa-${++this.requestIdCounter}`,
            method: 'connect',
            params: {
                minProtocol: 3,
                maxProtocol: 3,
                client: {
                    id: clientId,
                    version: '1.0.0',
                    platform,
                    mode: clientMode,
                },
                role,
                scopes,
                caps: [],
                commands: [],
                permissions: {},
                auth: authObj,
                locale: 'zh-TW',
                userAgent: 'pixel-agents/1.0.0',
                device: deviceObj,
            },
        };

        this.ws.send(JSON.stringify(connectReq));
        console.log(`[OpenClawAdapter] 已發送 connect 請求（device: ${this.deviceId ? this.deviceId.slice(0, 8) + '...' : 'none'}）`);
    }

    // ── 事件→狀態映射 ────────────────────────────────────────────

    /** 將 Gateway 事件映射為 agent 活動狀態 */
    private mapEventToActivity(eventName: string, payload?: Record<string, unknown>): void {
        // 心跳與健康檢查事件 — 忽略
        if (eventName === 'tick' || eventName === 'health' || eventName === 'presence') {
            return;
        }

        // ── 核心：agent 事件 ──
        // 實際格式：{ event: "agent", payload: { stream, data: { phase, ... }, sessionKey, runId } }
        if (eventName === 'agent' && payload) {
            const stream = payload['stream'] as string | undefined;
            const data = payload['data'] as Record<string, unknown> | undefined;
            const phase = data?.['phase'] as string | undefined;
            const sessionKey = payload['sessionKey'] as string | undefined;

            // 根據 sessionKey 分配給特定的 Agent，製造獨立動作的視覺效果
            if (sessionKey) {
                let hash = 0;
                for (let i = 0; i < sessionKey.length; i++) {
                    hash = sessionKey.charCodeAt(i) + ((hash << 5) - hash);
                }
                const assignedAgentId = (Math.abs(hash) % 3) + 1; // 假設最多 3 個 agent (1, 2, 3)

                // 如果這個事件分配的 Agent ID 不等於當前 Adapter 負責的 ID，則忽略
                if (assignedAgentId !== this.agentId) {
                    return;
                }
            }

            console.log(`[OpenClawAdapter] Agent ${this.agentId} 處理事件 (session: ${sessionKey}): stream=${stream}, phase=${phase}`);

            // lifecycle 串流：agent 工作的開始與結束
            if (stream === 'lifecycle') {
                if (phase === 'start') {
                    this.updateActivity('thinking');
                } else if (phase === 'end' || phase === 'done' || phase === 'complete') {
                    this.updateActivity('idle');
                }
                return;
            }

            // content 串流：模型正在產生文字（thinking）
            if (stream === 'content' || stream === 'assistant' || stream === 'message') {
                this.updateActivity('thinking');
                return;
            }

            // tool_use 串流：呼叫工具（coding）
            if (stream === 'tool_use' || stream === 'tool' || stream === 'tool_result') {
                if (phase === 'end' || phase === 'result') {
                    // 工具執行完畢，回到 thinking（等模型繼續）
                    this.updateActivity('thinking');
                } else {
                    this.updateActivity('coding');
                }
                return;
            }

            // error 串流
            if (stream === 'error') {
                this.updateActivity('error');
                return;
            }

            // 其他 agent 子事件 — 預設為 thinking
            this.updateActivity('thinking');
            return;
        }

        // 系統事件 — 忽略
        if (eventName.startsWith('system.')) {
            return;
        }

        // 其他未知事件 → 記錄但不改變狀態
        console.log(`[OpenClawAdapter] 未映射事件：${eventName}`, payload ? JSON.stringify(payload).slice(0, 200) : '');
    }

    // ── 狀態更新 ──────────────────────────────────────────────────

    /** 更新 agent 活動狀態並通知 webview */
    private updateActivity(activity: AgentActivity): void {
        const agent = this.agents.get(this.agentId);
        if (!agent || !this.webview) return;

        // 狀態未變化時不重複發送（error 例外，允許重複觸發）
        if (this.lastActivity === activity && activity !== 'error') return;

        this.lastActivity = activity;
        console.log(`[OpenClawAdapter] Agent ${this.agentId} 狀態 → ${activity}`);

        // 清除之前的工具狀態
        this.clearActiveTools(agent);
        this.webview.postMessage({ type: 'agentToolsClear', id: this.agentId });

        switch (activity) {
            case 'idle':
                agent.isWaiting = true;
                this.webview.postMessage({
                    type: 'agentStatus',
                    id: this.agentId,
                    status: 'waiting',
                });
                break;

            case 'thinking': {
                agent.isWaiting = false;
                this.webview.postMessage({ type: 'agentStatus', id: this.agentId, status: 'active' });

                // 模擬 'Read' 工具以觸發閱讀動畫
                const thinkToolId = `openclaw-think-${Date.now()}`;
                agent.activeToolIds.add(thinkToolId);
                agent.activeToolStatuses.set(thinkToolId, 'Thinking...');
                agent.activeToolNames.set(thinkToolId, 'Read');

                this.webview.postMessage({
                    type: 'agentToolStart',
                    id: this.agentId,
                    toolId: thinkToolId,
                    status: 'Thinking...',
                });
                break;
            }

            case 'coding': {
                agent.isWaiting = false;
                this.webview.postMessage({ type: 'agentStatus', id: this.agentId, status: 'active' });

                // 模擬 'Edit' 工具以觸發打字動畫
                const codeToolId = `openclaw-code-${Date.now()}`;
                agent.activeToolIds.add(codeToolId);
                agent.activeToolStatuses.set(codeToolId, 'Coding...');
                agent.activeToolNames.set(codeToolId, 'Edit');

                this.webview.postMessage({
                    type: 'agentToolStart',
                    id: this.agentId,
                    toolId: codeToolId,
                    status: 'Coding...',
                });
                break;
            }

            case 'error':
                agent.isWaiting = true;
                this.webview.postMessage({
                    type: 'agentToolPermission',
                    id: this.agentId,
                });
                break;
        }
    }

    /** 清除所有已追蹤的工具狀態 */
    private clearActiveTools(agent: AgentState): void {
        agent.activeToolIds.clear();
        agent.activeToolStatuses.clear();
        agent.activeToolNames.clear();
        agent.activeSubagentToolIds.clear();
        agent.activeSubagentToolNames.clear();

        // 清除卡住的 permission 泡泡
        this.webview?.postMessage({ type: 'agentToolPermissionClear', id: this.agentId });
    }
}
