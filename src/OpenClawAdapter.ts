import * as vscode from 'vscode';
import type { AgentState } from './types.js';

export const OPENCLAW_POLL_INTERVAL_MS = 1000;
export const OPENCLAW_GATEWAY_URL = 'http://127.0.0.1:8000/status';

export interface OpenClawStatusResponse {
    status: 'idle' | 'thinking' | 'coding' | 'error';
    message?: string;
}

export class OpenClawAdapter {
    private pollTimer: ReturnType<typeof setInterval> | null = null;
    private lastStatus: string | null = null;

    constructor(
        private agentId: number,
        private agents: Map<number, AgentState>,
        private webview: vscode.Webview | undefined
    ) { }

    public start(): void {
        if (this.pollTimer) return;

        console.log(`[OpenClawAdapter] Starting to poll OpenClaw gateway for agent ${this.agentId}...`);
        this.pollTimer = setInterval(() => this.poll(), OPENCLAW_POLL_INTERVAL_MS);

        // Initial poll right away
        this.poll();
    }

    public stop(): void {
        if (this.pollTimer) {
            clearInterval(this.pollTimer);
            this.pollTimer = null;
            console.log(`[OpenClawAdapter] Stopped polling OpenClaw gateway for agent ${this.agentId}.`);
        }
    }

    private async poll(): Promise<void> {
        try {
            const response = await fetch(OPENCLAW_GATEWAY_URL);
            if (!response.ok) {
                throw new Error(`HTTP error! status: ${response.status}`);
            }
            const data = (await response.json()) as OpenClawStatusResponse;
            this.handleStatus(data);
        } catch (error) {
            console.error(`[OpenClawAdapter] Error polling OpenClaw:`, error);
            // Treat as error state on fetch failure
            this.handleStatus({ status: 'error', message: 'Connection failed' });
        }
    }

    private handleStatus(data: OpenClawStatusResponse): void {
        const agent = this.agents.get(this.agentId);
        if (!agent || !this.webview) return;

        // Skip if status hasn't changed to avoid spamming the webview
        if (this.lastStatus === data.status && data.status !== 'error') {
            return;
        }

        this.lastStatus = data.status;
        console.log(`[OpenClawAdapter] Agent ${this.agentId} status changed to: ${data.status}`);

        // First, clear any active tools if we were doing something before
        this.clearActiveTools(agent);
        this.webview.postMessage({ type: 'agentToolsClear', id: this.agentId });

        switch (data.status) {
            case 'idle':
                agent.isWaiting = true;
                this.webview.postMessage({
                    type: 'agentStatus',
                    id: this.agentId,
                    status: 'waiting',
                });
                break;

            case 'thinking':
                agent.isWaiting = false;
                this.webview.postMessage({ type: 'agentStatus', id: this.agentId, status: 'active' });

                // Pretend to use a 'Read' or 'Think' tool to trigger reading/thinking animation
                const thinkToolId = `openclaw-think-${Date.now()}`;
                agent.activeToolIds.add(thinkToolId);
                agent.activeToolStatuses.set(thinkToolId, 'Thinking...');
                agent.activeToolNames.set(thinkToolId, 'Read'); // 'Read' triggers the reading animation in characters.ts

                this.webview.postMessage({
                    type: 'agentToolStart',
                    id: this.agentId,
                    toolId: thinkToolId,
                    status: 'Thinking...',
                });
                break;

            case 'coding':
                agent.isWaiting = false;
                this.webview.postMessage({ type: 'agentStatus', id: this.agentId, status: 'active' });

                // Pretend to use an 'Edit' tool to trigger typing animation (default)
                const codeToolId = `openclaw-code-${Date.now()}`;
                agent.activeToolIds.add(codeToolId);
                agent.activeToolStatuses.set(codeToolId, data.message || 'Coding...');
                agent.activeToolNames.set(codeToolId, 'Edit');

                this.webview.postMessage({
                    type: 'agentToolStart',
                    id: this.agentId,
                    toolId: codeToolId,
                    status: data.message || 'Coding...',
                });
                break;

            case 'error':
                agent.isWaiting = true; // Stop them from animating typing
                // We use the permission request bubble as an error indicator
                this.webview.postMessage({
                    type: 'agentToolPermission',
                    id: this.agentId
                });
                break;
        }
    }

    private clearActiveTools(agent: AgentState): void {
        agent.activeToolIds.clear();
        agent.activeToolStatuses.clear();
        agent.activeToolNames.clear();
        agent.activeSubagentToolIds.clear();
        agent.activeSubagentToolNames.clear();

        // Clear any stuck permission bubbles
        this.webview?.postMessage({ type: 'agentToolPermissionClear', id: this.agentId });
    }
}
