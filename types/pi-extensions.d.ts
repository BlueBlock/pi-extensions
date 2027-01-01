/**
 * Shared ambient TypeScript contracts for Pi coding agent extensions and
 * PiChamber (`pichamber.apiVersion: 1`).
 *
 * Kept as a `.d.ts` file included by `tsconfig.json` so individual extension
 * folders under `extensions/<name>/` need zero relative `../../` imports and
 * remain 100% standalone if copied individually into `~/.pi/agent/extensions/`.
 */

declare global {
  type PiChamberControlIcon =
    | 'artboard'
    | 'robot-2'
    | 'puzzle'
    | 'lightbulb'
    | 'shield-check'
    | 'eye'
    | 'brain'
    | 'search';

  type PiChamberTone = 'default' | 'info' | 'success' | 'warning' | 'error';

  interface PiChamberControlMenuItem {
    id?: string;
    label?: string;
    description?: string;
    command?: string;
    args?: string;
    disabled?: boolean;
    separator?: boolean;
  }

  interface PiChamberControlConfig {
    id: string;
    kind?: 'action' | 'button' | 'menu' | 'toggle';
    label: string;
    icon: PiChamberControlIcon;
    description?: string;
    command?: string;
    args?: string;
    open?: { panel: string; item?: string };
    attention?: 'warning' | 'error' | null;
    items?: PiChamberControlMenuItem[];
  }

  interface PiChamberPanelPatch {
    id: string;
    title?: string;
    icon?: string;
    badge?: string | null;
    count?: number | null;
    attention?: 'warning' | 'error' | null;
    body?: {
      html?: string;
      data?: unknown;
      blocks?: Array<{
        component: string;
        props: Record<string, unknown>;
      }>;
    };
  }

  interface PiChamberCardAction {
    label: string;
    command?: string;
    args?: string;
    open?: { panel: string; item?: string };
    variant?: 'default' | 'outline' | 'ghost' | 'danger';
    icon?: string;
    confirm?: string;
  }

  interface PiChamberCardConfig {
    id: string;
    title: string;
    component?: string;
    props?: Record<string, unknown>;
    blocks?: Array<{
      component: string;
      props: Record<string, unknown>;
    }>;
    actions?: PiChamberCardAction[];
  }

  interface PiChamberFormField {
    id: string;
    label: string;
    type?: 'text' | 'textarea' | 'select' | 'checkbox' | 'number';
    options?: string[];
    required?: boolean;
    placeholder?: string;
    min?: number;
    max?: number;
    initial?: string;
    /** Forbidden in PiChamber API v1 — always use `initial`. */
    defaultValue?: never;
  }

  interface PiChamberChooseOption {
    id: string;
    label: string;
    description?: string;
  }

  interface PiChamberAPI {
    apiVersion: 1;
    control?: (ctx: PiContext, config: PiChamberControlConfig) => Promise<void> | void;
    panel?: (ctx: PiContext, patch: PiChamberPanelPatch) => Promise<void> | void;
    card?: (ctx: PiContext, config: PiChamberCardConfig) => Promise<void> | void;
    form?: (
      ctx: PiContext,
      title: string,
      fields: PiChamberFormField[],
    ) => Promise<Record<string, string | boolean | undefined> | null | undefined>;
    choose?: (
      ctx: PiContext,
      title: string,
      options: PiChamberChooseOption[],
      opts?: { message?: string },
    ) => Promise<PiChamberChooseOption | null | undefined>;
  }

  interface PiModel {
    provider?: string;
    id?: string;
    contextWindow?: number;
    maxTokens?: number;
  }

  interface PiModelRegistry {
    getAvailable?: () => PiModel[];
    getAll?: () => PiModel[];
    find?: (provider: string, id: string) => PiModel | undefined;
  }

  interface PiUsage {
    input: number;
    output: number;
    reasoning?: number;
    cacheRead?: number;
    cacheWrite?: number;
    totalTokens?: number;
    cost?: {
      input: number;
      output: number;
      cacheRead: number;
      cacheWrite: number;
      total: number;
    };
  }

  interface PiUsageEntry {
    kind: string;
    provider: string;
    model: string;
    usage: PiUsage;
    note?: string;
  }

  interface PiSessionEntry {
    type?: string;
    customType?: string;
    data?: unknown;
    message?: PiMessage;
    summary?: string;
    command?: string;
    output?: string;
    excludeFromContext?: boolean;
    [key: string]: unknown;
  }

  interface PiSessionManager {
    getSessionId?: () => string;
    getSessionFile?: () => string | undefined;
    getBranch?: () => PiSessionEntry[];
    buildSessionContext?: () => { messages?: PiMessage[] } | null | undefined;
    appendUsage?: (kind: string, provider: string, model: string, usage: PiUsage, note?: string) => void;
  }

  interface PiContextUsage {
    tokens?: number | null;
    contextWindow?: number | null;
    percent?: number | null;
  }

  interface PiUI {
    notify?: (message: string, level?: 'info' | 'warning' | 'error') => void;
    setStatus?: (key: string, value: string | undefined) => void;
    input?: (title: string, initialValue?: string) => Promise<string | undefined>;
    select?: (title: string, options: string[]) => Promise<string | undefined>;
    confirm?: (title: string, message: string) => Promise<boolean>;
    setEditorText?: (text: string) => void;
  }

  interface PiContext {
    cwd?: string;
    model?: PiModel | null;
    modelRegistry?: PiModelRegistry;
    scopedModels?: Array<{ model?: PiModel } & PiModel>;
    sessionManager?: PiSessionManager;
    ui?: PiUI;
    signal?: AbortSignal;
    isIdle?: () => boolean;
    abort?: () => void;
    compact?: (options?: {
      customInstructions?: string;
      onComplete?: () => void;
      onError?: (err: unknown) => void;
    }) => void;
    getContextUsage?: () => PiContextUsage | null | undefined;
    getSystemPrompt?: () => string;
    getActiveTools?: () => Array<string | PiToolInfo>;
  }

  interface PiContentBlock {
    type?: string;
    text?: string;
    thinking?: string;
    name?: string;
    id?: string;
    arguments?: Record<string, unknown>;
    [key: string]: unknown;
  }

  interface PiMessage {
    role?: string;
    content?: string | PiContentBlock[];
    stopReason?: string;
    errorMessage?: string;
    usage?: Partial<PiUsage>;
    toolName?: string;
    toolCallId?: string;
    excludeFromContext?: boolean;
    details?: Record<string, unknown>;
    [key: string]: unknown;
  }

  interface PiToolInfo {
    name: string;
    namespace?: string | { name?: string; type?: string; kind?: string; source?: string };
    description?: string;
    parameters?: unknown;
    inputSchema?: unknown;
    outputSchema?: unknown;
    promptGuidelines?: unknown;
  }

  interface PiDecisionCapturePrefill {
    format?: 'deferred' | 'adr' | 'rule';
    status?: 'Deferred' | "Won't Do" | 'Accepted' | 'Proposed';
    title?: string;
    why?: string;
    alternative?: string;
    revisitTrigger?: string;
  }

  interface PiDecisionCaptureOpenEvent {
    ctx: PiContext;
    prefill?: PiDecisionCapturePrefill | null;
    ack?: () => void;
  }

  interface PiLiveReviewerModelEvent {
    reviewerModel: string;
    thinkingLevel?: string;
  }

  interface PiLiveReviewerQueryModelEvent {
    respond: (info: PiLiveReviewerModelEvent) => void;
  }

  interface PiExtensionEventMap {
    'pi-decision-capture:open': PiDecisionCaptureOpenEvent;
    'pi-live-reviewer:model': PiLiveReviewerModelEvent;
    'pi-live-reviewer:query-model': PiLiveReviewerQueryModelEvent;
  }

  interface PiEventsBus {
    on?: {
      <K extends keyof PiExtensionEventMap>(
        channel: K,
        handler: (payload: PiExtensionEventMap[K]) => void,
      ): (() => void) | void;
      (channel: string, handler: (payload: unknown) => void): (() => void) | void;
    };
    emit?: {
      <K extends keyof PiExtensionEventMap>(channel: K, payload: PiExtensionEventMap[K]): void;
      (channel: string, payload: unknown): void;
    };
  }

  interface PiCommandDefinition {
    description: string;
    handler: (args: string, ctx: PiContext) => Promise<void> | void;
  }

  interface PiMessageRendererTheme {
    bold?: (text: string) => string;
    fg?: (color: string, text: string) => string;
  }

  interface PiMessageRenderResult {
    render: (width?: number) => string[];
    invalidate: () => void;
  }

  type PiMessageRenderer = (
    message: PiMessage,
    options?: { expanded?: boolean },
    theme?: PiMessageRendererTheme | null,
  ) => PiMessageRenderResult;

  interface PiSendMessageInput {
    customType: string;
    content: string;
    display?: boolean;
    details?: Record<string, unknown>;
  }

  interface PiSendMessageOptions {
    triggerTurn?: boolean;
    deliverAs?: 'steer' | 'followUp' | 'nextTurn';
  }

  interface PiExtensionAPI {
    on: (event: string, handler: (event: any, ctx: PiContext) => any) => void;
    registerCommand: (name: string, def: PiCommandDefinition) => void;
    registerTool?: (def: unknown) => void;
    registerMessageRenderer?: (customType: string, renderer: PiMessageRenderer) => void;
    sendMessage?: (message: PiSendMessageInput, options?: PiSendMessageOptions) => void;
    appendEntry?: (customType: string, data: unknown) => void;
    appendUsage?: (entry: PiUsageEntry) => void;
    setModel?: (model: PiModel) => Promise<boolean> | boolean;
    getActiveTools?: () => Array<string | PiToolInfo>;
    getAllTools?: () => PiToolInfo[];
    events?: PiEventsBus;
  }

  interface PiSessionLivenessRegistry {
    version: 1;
    register: (opts: {
      name: string;
      sessionId: string;
      sessionFile?: string;
      isActive: () => boolean;
    }) => () => void;
  }

  var pichamber: PiChamberAPI | undefined;
}

export {};
