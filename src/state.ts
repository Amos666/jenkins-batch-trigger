import * as vscode from "vscode";
import * as vm from "vm";
import { TreeNode, TreeConfig, genId, ParamTemplate, nextId, Job, LogExtractRule, LogExtractRuleKind, LogExtractStrategy, LogExtractResult, WebviewUiState } from "./types";
import { GlobalStore } from "./globalStore";
import { JenkinsClient, JenkinsCredsProvider } from "./jenkinsClient";
import { JobPickerPanel } from "./jobPickerPanel";
import { ActionStore } from "./actionStore";
import { ActionEngine, resolveTemplate } from "./actionEngine";
import { BuildPoller, BuildCompleteInfo } from "./buildPoller";
import { ActionsConfigFile, ActionContext, emptyActionsConfig } from "./actionTypes";
import { t } from "./i18n";

/** Snapshot pushed to the webview whenever shared state changes. */
export interface Snapshot {
  selectedNodes: TreeNode[];
  paramTemplates: ParamTemplate[];
  paramTplCategories: string[];
  logExtractRules: LogExtractRule[];
  preEnabledPipelines: string[];
  postEnabledPipelines: string[];
}

/**
 * Single source of truth for the user-defined tree + selection.
 * Tree structure is stored in VSCode globalState (shared across workspaces).
 * No server calls happen on startup — only when user explicitly adds/refreshes.
 */
export class StateService {
  private readonly client: JenkinsClient;
  private readonly creds: JenkinsCredsProvider;
  private readonly picker: JobPickerPanel;
  private tree: { refresh(): void } | undefined;
  private webview:
    | {
        pushState(s: Snapshot): void;
        pushFilter(search: string, status: string): void;
        pushLog(msg: string): void;
      }
    | undefined;

  /** The user-defined tree (folders + job references). */
  treeConfig: TreeConfig;
  /** IDs of currently checked job nodes. */
  selected = new Set<string>();
  paramTemplates: ParamTemplate[];
  /** Ordered list of param-template category names. */
  paramTplCategories: string[];
  /** User-defined log extraction rules. */
  logExtractRules: LogExtractRule[];
  /** Current sidebar filter text (empty = show all). */
  filterText = "";

  /* ---- Action system ---- */
  readonly actionStore: ActionStore;
  readonly actionEngine: ActionEngine;
  readonly poller: BuildPoller;
  private actionsConfig: ActionsConfigFile | null = null;
  /** Sync cache of pre-enabled pipeline jobPaths. */
  private preEnabledPipelines = new Set<string>();
  /** Sync cache of post-enabled pipeline jobPaths. */
  private postEnabledPipelines = new Set<string>();
  /** Optional secondary logger (OutputChannel) for action lifecycle logs. */
  outputLogger: ((msg: string) => void) | null = null;

  constructor(
    private readonly store: GlobalStore,
    credsProvider: JenkinsCredsProvider,
    private readonly extensionUri: vscode.Uri,
    globalStorageUri: vscode.Uri
  ) {
    this.treeConfig = store.loadTree();
    this.creds = credsProvider;
    this.client = new JenkinsClient(credsProvider);
    // Forward all Jenkins network activity to the webview log panel.
    this.client.logger = (msg) => this.pushLog(msg);
    this.paramTemplates = store.loadParamTemplates();
    this.paramTplCategories = store.loadTplCategories();
    this.logExtractRules = store.loadLogExtractRules();
    this.picker = new JobPickerPanel();

    // Action system initialization.
    this.actionStore = new ActionStore(globalStorageUri);
    this.actionEngine = new ActionEngine((msg) => this.pushLog(msg));
    this.poller = new BuildPoller(
      this.client,
      (info) => void this.onBuildComplete(info),
      (msg) => this.pushLog(msg)
    );
  }

  attach(tree: { refresh(): void }, webview: { pushState(s: Snapshot): void; pushFilter(search: string, status: string): void; pushLog(msg: string): void }): void {
    this.tree = tree;
    this.webview = webview;
  }

  /** Push a log line to the webview activity log panel. */
  pushLog(msg: string): void {
    this.webview?.pushLog(msg);
  }

  /** Log an action lifecycle line to both the webview panel and OutputChannel. */
  private logAction(msg: string): void {
    this.pushLog(msg);
    this.outputLogger?.(msg);
  }

  /** Format a params record as "k=v, k=v" for action logs. */
  private fmtParams(params: Record<string, string>): string {
    const keys = Object.keys(params);
    return keys.length ? keys.map((k) => `${k}=${params[k]}`).join(", ") : "(empty)";
  }

  snapshot(): Snapshot {
    const selectedNodes = [...this.selected]
      .map((id) => this.treeConfig.nodes[id])
      .filter((n): n is TreeNode => !!n && n.type === "job");
    return {
      selectedNodes,
      paramTemplates: this.paramTemplates,
      paramTplCategories: this.paramTplCategories,
      logExtractRules: this.logExtractRules,
      preEnabledPipelines: [...this.preEnabledPipelines],
      postEnabledPipelines: [...this.postEnabledPipelines],
    };
  }

  /* ---------------- Jenkins connection ---------------- */

  async readJenkinsUrl(): Promise<{ url: string; username: string }> {
    const s = await this.creds.readSettings();
    return { url: s.url, username: s.username };
  }

  async getConnConfig(): Promise<{ url: string; username: string; trustSelfSignedCert: boolean }> {
    const s = await this.creds.readSettings();
    return { url: s.url, username: s.username, trustSelfSignedCert: s.trustSelfSignedCert };
  }

  async testConnection(settings: {
    url: string;
    username: string;
    apiToken: string;
    trustSelfSignedCert: boolean;
  }): Promise<{ ok: boolean; error?: string; jobCount?: number }> {
    try {
      let apiToken = settings.apiToken;
      if (!apiToken) {
        const current = await this.creds.readSettings();
        apiToken = current.apiToken;
      }
      if (!settings.url || !settings.username || !apiToken) {
        return { ok: false, error: t("state.fieldsRequired") };
      }
      const testProvider: JenkinsCredsProvider = {
        readSettings: async () => ({
          url: settings.url,
          username: settings.username,
          apiToken,
          trustSelfSignedCert: settings.trustSelfSignedCert,
        }),
        writeSettings: this.creds.writeSettings.bind(this.creds),
        saveToken: this.creds.saveToken.bind(this.creds),
        getProxyUrl: this.creds.getProxyUrl.bind(this.creds),
        shouldUseProxy: this.creds.shouldUseProxy.bind(this.creds),
      };
      const testClient = new JenkinsClient(testProvider);
      // Forward test-connection network logs to the webview as well.
      testClient.logger = (msg) => this.pushLog(msg);
      const jobs = await testClient.listJobsInFolder("");
      return { ok: true, jobCount: jobs.length };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  }

  async saveConnection(settings: {
    url: string;
    username: string;
    apiToken: string;
    trustSelfSignedCert: boolean;
  }): Promise<{ ok: boolean; error?: string }> {
    try {
      await this.creds.writeSettings({
        url: settings.url,
        username: settings.username,
        trustSelfSignedCert: settings.trustSelfSignedCert,
      });
      if (settings.apiToken) {
        await this.creds.saveToken(settings.apiToken);
      }
      return { ok: true };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  }

  /* ---------------- tree structure ---------------- */

  private notifyTree(): void {
    this.tree?.refresh();
  }
  private pushWebview(): void {
    this.webview?.pushState(this.snapshot());
  }
  private saveTree(): void {
    this.store.saveTree(this.treeConfig);
  }

  /** Set the sidebar filter text and refresh the tree. */
  setFilter(text: string): void {
    this.filterText = text.trim().toLowerCase();
    this.notifyTree();
  }

  /** Check if a node (or its descendants) matches the current filter. */
  nodeMatchesFilter(node: TreeNode): boolean {
    if (!this.filterText) return true;
    if (node.name.toLowerCase().includes(this.filterText)) return true;
    if (node.type === "job" && node.jobPath && node.jobPath.toLowerCase().includes(this.filterText)) return true;
    if (node.type === "folder") {
      return Object.values(this.treeConfig.nodes).some(
        (child) => child.parentId === node.id && this.nodeMatchesFilter(child)
      );
    }
    return false;
  }

  /** Get root-level nodes (filtered). */
  getRootNodes(): TreeNode[] {
    return this.treeConfig.rootIds
      .map((id) => this.treeConfig.nodes[id])
      .filter((n): n is TreeNode => !!n)
      .filter((n) => this.nodeMatchesFilter(n));
  }

  /** Get children of a folder node (filtered). */
  getChildren(parentId: string | null): TreeNode[] {
    if (parentId === null) {
      return this.getRootNodes();
    }
    return Object.values(this.treeConfig.nodes)
      .filter((n) => n.parentId === parentId)
      .filter((n): n is TreeNode => !!n)
      .filter((n) => this.nodeMatchesFilter(n));
  }

  /** Create a new folder node under a parent (or root if null). */
  addFolder(parentId: string | null, name: string): TreeNode {
    const node: TreeNode = {
      id: genId(),
      type: "folder",
      name,
      parentId,
    };
    this.treeConfig.nodes[node.id] = node;
    if (parentId === null) {
      this.treeConfig.rootIds.push(node.id);
    }
    this.saveTree();
    this.notifyTree();
    return node;
  }

  /** Rename a node. */
  renameNode(id: string, name: string): void {
    const node = this.treeConfig.nodes[id];
    if (!node) return;
    node.name = name;
    this.saveTree();
    this.notifyTree();
  }

  /** Delete a node and all its descendants (cascade). */
  deleteNode(id: string): void {
    this.deleteNodes([id]);
  }

  /** Batch delete multiple nodes (cascade delete for folders). */
  deleteNodes(ids: string[]): void {
    if (ids.length === 0) return;

    // Collect all descendant IDs recursively for each node.
    const toDelete = new Set<string>();
    const collect = (nodeId: string) => {
      toDelete.add(nodeId);
      for (const child of Object.values(this.treeConfig.nodes)) {
        if (child.parentId === nodeId) {
          collect(child.id);
        }
      }
    };
    for (const id of ids) {
      if (this.treeConfig.nodes[id]) {
        collect(id);
      }
    }

    // Remove from selection.
    for (const did of toDelete) {
      this.selected.delete(did);
    }

    // Remove from rootIds if root-level.
    this.treeConfig.rootIds = this.treeConfig.rootIds.filter((rid) => !toDelete.has(rid));

    // Delete all nodes.
    for (const did of toDelete) {
      delete this.treeConfig.nodes[did];
    }

    this.saveTree();
    this.notifyTree();
    this.pushWebview();
  }

  /**
   * Add job nodes under a parent folder.
   * User inputs a Jenkins pipeline path → fetch jobs under that path → tree-style picker.
   * Selected jobs are added as child nodes of the parent folder.
   */
  async addJobNodes(parentId: string | null): Promise<void> {
    // 1. Ask user for Jenkins folder path.
    const folderPath = await vscode.window.showInputBox({
      prompt: t("state.jobPathPrompt"),
      placeHolder: t("state.jobPathPlaceholder"),
      ignoreFocusOut: true,
    });
    if (folderPath === undefined) return;

    // 2. Fetch jobs under that path from Jenkins server.
    let jobs;
    try {
      jobs = await this.client.listJobsInFolder(folderPath.trim());
    } catch (e) {
      void vscode.window.showErrorMessage(
        t("state.fetchFailed", { path: folderPath, error: (e as Error).message })
      );
      return;
    }
    if (!jobs.length) {
      void vscode.window.showInformationMessage(t("state.noJobs", { path: folderPath || "/" }));
      return;
    }

    // 3. Open a dedicated picker panel with tree-style layout + search filter.
    const selectedJobs = await this.picker.show(jobs, folderPath.trim(), this.extensionUri);
    if (!selectedJobs || selectedJobs.length === 0) return;

    // 4. Create job nodes under the parent, preserving the sub-folder hierarchy.
    // The input folderPath is the "root" of this batch; relative sub-paths
    // become user-defined folder nodes in the sidebar tree.
    const basePath = folderPath.trim();
    const folderCache = new Map<string, string>(); // relativePath -> nodeId

    /**
     * Get or create a folder node for a relative path like "sub-team/deep".
     * Returns the node ID of the deepest folder.
     */
    const getOrCreateFolder = (relativePath: string): string | null => {
      if (!relativePath) return parentId;
      if (folderCache.has(relativePath)) return folderCache.get(relativePath)!;

      const parts = relativePath.split("/");
      let curParentId = parentId;
      let builtPath = "";

      for (const part of parts) {
        builtPath = builtPath ? `${builtPath}/${part}` : part;
        if (folderCache.has(builtPath)) {
          curParentId = folderCache.get(builtPath)!;
          continue;
        }
        // Check if a folder with this name already exists under the current parent.
        const existing = Object.values(this.treeConfig.nodes).find(
          (n) => n.type === "folder" && n.parentId === curParentId && n.name === part
        );
        if (existing) {
          folderCache.set(builtPath, existing.id);
          curParentId = existing.id;
          continue;
        }
        // Create new folder node.
        const folderNode: TreeNode = {
          id: genId(),
          type: "folder",
          name: part,
          parentId: curParentId,
        };
        this.treeConfig.nodes[folderNode.id] = folderNode;
        if (curParentId === null) {
          this.treeConfig.rootIds.push(folderNode.id);
        }
        folderCache.set(builtPath, folderNode.id);
        curParentId = folderNode.id;
      }

      return curParentId;
    };

    let added = 0;
    for (const job of selectedJobs) {
      const shortName = job.name.split("/").pop() || job.name;

      // Compute relative path from basePath.
      let relativeFolder = "";
      if (basePath && job.name.startsWith(basePath + "/")) {
        const rest = job.name.slice(basePath.length + 1);
        const slashIdx = rest.lastIndexOf("/");
        if (slashIdx > 0) {
          relativeFolder = rest.slice(0, slashIdx);
        }
      } else if (!basePath) {
        // Base is root — the folder is the path without the job name.
        const slashIdx = job.name.lastIndexOf("/");
        if (slashIdx > 0) {
          relativeFolder = job.name.slice(0, slashIdx);
        }
      }

      const jobParentId = getOrCreateFolder(relativeFolder);
      const node: TreeNode = {
        id: genId(),
        type: "job",
        name: shortName,
        parentId: jobParentId,
        jobPath: job.name,
        jobUrl: job.url,
        folder: job.folder,
        status: job.status,
        build: job.build,
        dur: job.dur,
        time: job.time,
        buildNumber: job.buildNumber,
        queue: job.queue,
      };
      this.treeConfig.nodes[node.id] = node;
      if (jobParentId === null) {
        this.treeConfig.rootIds.push(node.id);
      }
      added++;
    }

    this.saveTree();
    this.notifyTree();
    void vscode.window.showInformationMessage(t("state.addedJobs", { count: added }));
  }

  /* ---------------- selection ---------------- */

  toggleSelect(nodeId: string, value: boolean): void {
    if (value) {
      this.selected.add(nodeId);
    } else {
      this.selected.delete(nodeId);
    }
    this.notifyTree();
    this.pushWebview();
  }

  /** Select/deselect all job nodes under a folder (recursive). */
  selectFolder(folderId: string, value: boolean): void {
    const collectJobs = (parentId: string): string[] => {
      const ids: string[] = [];
      for (const node of Object.values(this.treeConfig.nodes)) {
        if (node.parentId === parentId) {
          if (node.type === "job") {
            ids.push(node.id);
          } else if (node.type === "folder") {
            ids.push(...collectJobs(node.id));
          }
        }
      }
      return ids;
    };

    const jobIds = collectJobs(folderId);
    for (const id of jobIds) {
      if (value) {
        this.selected.add(id);
      } else {
        this.selected.delete(id);
      }
    }
    this.notifyTree();
    this.pushWebview();
  }

  clearSelection(): void {
    this.selected.clear();
    this.notifyTree();
    this.pushWebview();
  }

  /** Get selected job nodes. */
  getSelectedJobs(): TreeNode[] {
    return [...this.selected]
      .map((id) => this.treeConfig.nodes[id])
      .filter((n): n is TreeNode => !!n && n.type === "job");
  }

  /* ---------------- refresh status ---------------- */

  /**
   * Refresh status of all selected job nodes.
   * @param mode "all" (default) refresh every selected job;
   *             "nonTerminal" only refresh jobs whose status is not terminal
   *             (i.e. running, unknown). Terminal states
   *             (success/failed/aborted) are skipped to save requests,
   *             UNLESS the job still has queue > 0 (queued), in which case
   *             it is still refreshed until the queued build starts.
   */
  async refreshSelected(mode: "all" | "nonTerminal" = "all"): Promise<{ errors: string[] }> {
    const allJobs = this.getSelectedJobs();
    if (allJobs.length === 0) {
      return { errors: [] };
    }
    // Terminal statuses that don't need re-querying during auto-refresh.
    // However, if a terminal-state job still has queue > 0 (queued), it must
    // still be refreshed so we can detect when the queued build starts.
    const TERMINAL = new Set(["success", "failed", "aborted"]);
    const jobs =
      mode === "nonTerminal"
        ? allJobs.filter((j) => !TERMINAL.has(j.status || "unknown") || (j.queue && j.queue > 0))
        : allJobs;
    if (jobs.length === 0) {
      return { errors: [] };
    }
    try {
      const updates = await this.client.refreshJobNodes(jobs);
      for (const node of jobs) {
        if (!node.jobPath) continue;
        const update = updates.get(node.jobPath);
        if (update) {
          Object.assign(node, update);
        }
      }
      this.saveTree();
      this.notifyTree();
      this.pushWebview();
      return { errors: [] };
    } catch (e) {
      return { errors: [(e as Error).message] };
    }
  }

  /** Refresh status of all job nodes under a specific folder node (recursive). */
  async refreshNodeStatus(folderId: string): Promise<void> {
    const collectJobs = (parentId: string): TreeNode[] => {
      const jobs: TreeNode[] = [];
      for (const node of Object.values(this.treeConfig.nodes)) {
        if (node.parentId === parentId) {
          if (node.type === "job") {
            jobs.push(node);
          } else if (node.type === "folder") {
            jobs.push(...collectJobs(node.id));
          }
        }
      }
      return jobs;
    };

    const jobsToRefresh = collectJobs(folderId);
    if (jobsToRefresh.length === 0) {
      void vscode.window.showInformationMessage(t("state.noJobsToRefresh"));
      return;
    }

    try {
      const updates = await this.client.refreshJobNodes(jobsToRefresh);
      for (const node of jobsToRefresh) {
        if (!node.jobPath) continue;
        const update = updates.get(node.jobPath);
        if (update) {
          Object.assign(node, update);
        }
      }
      this.saveTree();
      this.notifyTree();
      this.pushWebview();
      void vscode.window.showInformationMessage(t("state.refreshed", { count: jobsToRefresh.length }));
    } catch (e) {
      void vscode.window.showErrorMessage(t("state.refreshFailed", { error: (e as Error).message }));
    }
  }

  /* ---------------- param templates ---------------- */

  saveParamTemplate(name: string, params: [string, string][]): void {
    const existing = this.paramTemplates.find((t) => t.name === name);
    if (existing) {
      existing.params = params;
    } else {
      this.paramTemplates.push({ id: nextId(), name, params });
    }
    this.store.saveParamTemplates(this.paramTemplates);
    this.notifyTree();
  }

  deleteParamTemplate(id: number): void {
    if (id === 0) return;
    this.paramTemplates = this.paramTemplates.filter((t) => t.id !== id);
    this.store.saveParamTemplates(this.paramTemplates);
    this.notifyTree();
  }

  /** Reorder param templates to match the given id sequence (drag & drop). */
  reorderParamTemplates(ids: number[]): void {
    const byId = new Map(this.paramTemplates.map((t) => [t.id, t]));
    const ordered: ParamTemplate[] = [];
    for (const id of ids) {
      const tpl = byId.get(id);
      if (tpl) {
        ordered.push(tpl);
        byId.delete(id);
      }
    }
    for (const tpl of byId.values()) ordered.push(tpl);
    this.paramTemplates = ordered;
    this.store.saveParamTemplates(this.paramTemplates);
    this.notifyTree();
  }

  /** Create a new template category. Returns false if it already exists. */
  addTplCategory(name: string): boolean {
    const trimmed = name.trim();
    if (!trimmed || this.paramTplCategories.includes(trimmed)) {
      return false;
    }
    this.paramTplCategories.push(trimmed);
    this.store.saveTplCategories(this.paramTplCategories);
    this.notifyTree();
    return true;
  }

  /** Delete a category; templates in it move back to uncategorized. */
  deleteTplCategory(name: string): void {
    if (!this.paramTplCategories.includes(name)) return;
    this.paramTplCategories = this.paramTplCategories.filter((c) => c !== name);
    this.store.saveTplCategories(this.paramTplCategories);
    for (const tpl of this.paramTemplates) {
      if (tpl.category === name) {
        delete tpl.category;
      }
    }
    this.store.saveParamTemplates(this.paramTemplates);
    this.notifyTree();
  }

  /** Assign a template to a category (empty string = uncategorized). */
  setTplCategory(id: number, category: string): void {
    const tpl = this.paramTemplates.find((t) => t.id === id);
    if (!tpl) return;
    if (category) {
      tpl.category = category;
    } else {
      delete tpl.category;
    }
    this.store.saveParamTemplates(this.paramTemplates);
    this.notifyTree();
  }

  /** Reorder categories to match the given name sequence (drag & drop). */
  reorderTplCategories(names: string[]): void {
    const known = new Set(this.paramTplCategories);
    const ordered = names.filter((n) => known.has(n));
    for (const n of this.paramTplCategories) {
      if (!ordered.includes(n)) ordered.push(n);
    }
    this.paramTplCategories = ordered;
    this.store.saveTplCategories(ordered);
    this.notifyTree();
  }

  /* ---------------- log extract rules ---------------- */

  /** Create or update (by name) a log extraction rule. */
  saveLogExtractRule(
    name: string,
    kind: LogExtractRuleKind,
    pattern: string,
    code: string,
    strategy: LogExtractStrategy,
    targetKey: string
  ): void {
    const existing = this.logExtractRules.find((r) => r.name === name);
    const key = targetKey.trim() || undefined;
    const update = (r: LogExtractRule): void => {
      r.kind = kind;
      r.pattern = kind === "regex" ? pattern : undefined;
      r.code = kind === "script" ? code : undefined;
      r.strategy = strategy;
      r.targetKey = key;
    };
    if (existing) {
      update(existing);
    } else {
      const r: LogExtractRule = { id: nextId(), name, strategy };
      update(r);
      this.logExtractRules.push(r);
    }
    this.store.saveLogExtractRules(this.logExtractRules);
    this.notifyTree();
  }

  deleteLogExtractRule(id: number): void {
    this.logExtractRules = this.logExtractRules.filter((r) => r.id !== id);
    this.store.saveLogExtractRules(this.logExtractRules);
    this.notifyTree();
  }

  /**
   * Fetch a build's full console log and apply the given rules.
   * The log is fetched once; regex rules scan line by line, script rules run
   * in a vm sandbox with `log` / `lines` variables and a 5s timeout.
   */
  async extractJobLog(
    jobPath: string,
    buildNumber: number,
    rules: { name: string; kind?: LogExtractRuleKind; pattern?: string; code?: string; strategy: LogExtractStrategy }[]
  ): Promise<LogExtractResult[]> {
    const text = await this.client.getConsoleText(jobPath, buildNumber);
    const lines = text.split(/\r?\n/);
    return rules.map((rule) => {
      if (rule.kind === "script") {
        return this.runExtractScript(rule.name, rule.code || "", text, lines);
      }
      let re: RegExp;
      try {
        re = new RegExp(rule.pattern || "");
      } catch (e) {
        return { name: rule.name, matched: false, values: [], error: (e as Error).message };
      }
      const values: string[] = [];
      for (const line of lines) {
        const m = re.exec(line);
        if (m) {
          values.push(m[1] !== undefined ? m[1] : m[0]);
          if (rule.strategy === "first") break;
        }
      }
      if (values.length === 0) {
        return { name: rule.name, matched: false, values: [] };
      }
      if (rule.strategy === "last") {
        return { name: rule.name, matched: true, values: [values[values.length - 1]] };
      }
      return { name: rule.name, matched: true, values };
    });
  }

  private runExtractScript(name: string, code: string, log: string, lines: string[]): LogExtractResult {
    if (!code.trim()) {
      return { name, matched: false, values: [], error: t("state.leScriptEmpty") };
    }
    try {
      const sandbox: { log: string; lines: string[]; result?: unknown } = { log, lines };
      const completion = vm.runInNewContext(code, sandbox, { timeout: 5000, filename: "log-extract-script.js" });
      const raw = sandbox.result !== undefined ? sandbox.result : completion;
      if (raw === undefined || raw === null) {
        return { name, matched: false, values: [] };
      }
      const values = (Array.isArray(raw) ? raw : [raw])
        .map((x) => String(x))
        .filter((s) => s !== "");
      return { name, matched: values.length > 0, values };
    } catch (e) {
      return { name, matched: false, values: [], error: (e as Error).message };
    }
  }

  /** Overwrite the Default template (id=0) with new params. */
  overwriteDefaultTpl(params: [string, string][]): void {
    const def = this.paramTemplates.find((t) => t.id === 0);
    if (def) {
      def.params = params;
    } else {
      this.paramTemplates.unshift({ id: 0, name: "default", params });
    }
    this.store.saveParamTemplates(this.paramTemplates);
    this.notifyTree();
  }

  saveActiveTpl(name: string | undefined): void {
    this.store.saveActiveTpl(name);
  }

  loadActiveTpl(): string | undefined {
    return this.store.loadActiveTpl();
  }

  saveUiState(s: WebviewUiState): void {
    this.store.saveUiState(s);
  }

  loadUiState(): WebviewUiState | undefined {
    return this.store.loadUiState();
  }

  /* ---------------- Jenkins actions (webview rpc) ---------------- */

  async trigger(
    nodeIds: string[],
    params: Record<string, string>,
    jobParamsMap?: Record<string, Record<string, string>>
  ): Promise<{ errors: string[] }> {
    const errors: string[] = [];
    const cfg = await this.getActionsConfig();

    for (const id of nodeIds) {
      const node = this.treeConfig.nodes[id];
      if (!node || node.type !== "job" || !node.jobPath) {
        errors.push(t("state.unknownJob", { id }));
        continue;
      }
      // Merge: start from the global/template params, then overlay per-job
      // params (same-named keys are overridden by per-job values). Jobs without
      // per-job params just use the global params as-is.
      const perJob = (jobParamsMap && jobParamsMap[id]) || {};
      const effectiveParams = { ...params, ...perJob };
      const pipelineId = node.jobPath;
      const preEnabled = cfg.pre_enabled_pipelines.includes(pipelineId);
      const postEnabled = cfg.post_enabled_pipelines.includes(pipelineId);

      // ---- Pre-actions ----
      if (preEnabled && cfg.pre_actions.length > 0) {
        const state = await this.actionStore.loadState(pipelineId);
        const ctx = this.buildActionContext(effectiveParams, state, node);
        this.logAction(t("state.preActionStart", { path: pipelineId, n: cfg.pre_actions.length }));
        this.logAction(t("state.preActionCtx", { path: pipelineId, params: this.fmtParams(effectiveParams) }));
        const result = await this.actionEngine.executePreActions(cfg.pre_actions, ctx);
        if (!result.ok) {
          const msg = t("state.preActionFailed", { name: node.name, error: result.errors.join("; ") });
          this.logAction(msg);
          errors.push(msg);
          continue;
        }
        // Merge mutated pipeline_params back into effectiveParams.
        Object.assign(effectiveParams, ctx.pipeline_params);
        this.logAction(t("state.preActionDone", { path: pipelineId, params: this.fmtParams(effectiveParams) }));
      } else if (preEnabled) {
        this.logAction(t("state.preActionSkipNone", { path: pipelineId }));
      }

      // ---- Trigger ----
      let queueUrl: string | undefined;
      try {
        queueUrl = await this.client.triggerBuild(node.jobPath, effectiveParams);
        this.logAction(
          t("state.triggerOk", { path: pipelineId, queue: queueUrl || "(no queue url)" })
        );
      } catch (e) {
        const msg = `${node.name}: ${(e as Error).message}`;
        this.logAction(t("state.triggerFailedLog", { path: pipelineId, error: msg }));
        errors.push(msg);
        continue;
      }

      // ---- Register for post-action polling ----
      // Post-actions run on ANY terminal result (success/failure/aborted), so we
      // always watch when post is enabled, regardless of expected outcome.
      if (postEnabled && cfg.post_actions.length > 0) {
        this.logAction(t("state.postWatchRegister", { path: pipelineId, queue: queueUrl || "(none)" }));
        this.poller.watch(pipelineId, node.jobPath, queueUrl || null, effectiveParams);
      }
    }
    // Refresh status of triggered jobs.
    const triggeredNodes = nodeIds
      .map((id) => this.treeConfig.nodes[id])
      .filter((n): n is TreeNode => !!n && n.type === "job");
    if (triggeredNodes.length > 0) {
      try {
        const updates = await this.client.refreshJobNodes(triggeredNodes);
        for (const node of triggeredNodes) {
          if (!node.jobPath) continue;
          const update = updates.get(node.jobPath);
          if (update) {
            Object.assign(node, update);
          }
        }
        this.saveTree();
      } catch {
        // Status refresh failure is non-fatal.
      }
    }
    this.notifyTree();
    return { errors };
  }

  async abort(nodeIds: string[]): Promise<{ errors: string[] }> {
    const errors: string[] = [];
    const candidates: TreeNode[] = [];
    for (const id of nodeIds) {
      const node = this.treeConfig.nodes[id];
      if (!node || node.type !== "job" || !node.jobPath) continue;
      candidates.push(node);
    }
    // Refresh actual status from Jenkins before gating, so stale local state
    // doesn't silently skip aborting jobs that are really running.
    if (candidates.length > 0) {
      try {
        const updates = await this.client.refreshJobNodes(candidates);
        for (const node of candidates) {
          if (!node.jobPath) continue;
          const update = updates.get(node.jobPath);
          if (update) {
            Object.assign(node, update);
          }
        }
      } catch {
        // Non-fatal; fall back to cached status for the gate below.
      }
    }
    const aborted: TreeNode[] = [];
    for (const node of candidates) {
      if (node.status !== "running" || !node.buildNumber) continue;
      try {
        await this.client.abortBuild(node.jobPath!, node.buildNumber);
        aborted.push(node);
      } catch (e) {
        errors.push(`${node.name}: ${(e as Error).message}`);
      }
    }

    // Guarantee post-actions run for aborted builds even if the poller lost its
    // watch (dropped as stale while queued, or lost on a reload). Re-register
    // only when missing so the original watch (with trigger params) is kept.
    if (aborted.length > 0) {
      const cfg = await this.getActionsConfig();
      if (cfg.post_actions.length > 0) {
        for (const node of aborted) {
          if (!node.jobPath || !node.buildNumber) continue;
          if (!cfg.post_enabled_pipelines.includes(node.jobPath)) continue;
          if (this.poller.isWatching(node.jobPath, node.buildNumber)) continue;
          this.poller.watchBuild(node.jobPath, node.jobPath, node.buildNumber, {});
        }
      }
    }

    // Refresh status.
    const abortedNodes = nodeIds
      .map((id) => this.treeConfig.nodes[id])
      .filter((n): n is TreeNode => !!n && n.type === "job");
    if (abortedNodes.length > 0) {
      try {
        const updates = await this.client.refreshJobNodes(abortedNodes);
        for (const node of abortedNodes) {
          if (!node.jobPath) continue;
          const update = updates.get(node.jobPath);
          if (update) {
            Object.assign(node, update);
          }
        }
        this.saveTree();
      } catch {
        // Non-fatal.
      }
    }
    this.notifyTree();
    return { errors };
  }

  /* ---------------- Action system ---------------- */

  private buildActionContext(
    triggerParams: Record<string, string>,
    state: Record<string, unknown>,
    node: TreeNode
  ): ActionContext {
    return {
      trigger: { params: { ...triggerParams } },
      pipeline_logs: "",
      state,
      pipeline_params: { ...triggerParams },
      env: { ...process.env } as Record<string, string | undefined>,
      pipeline: { name: node.name, jobPath: node.jobPath || "" },
      run: { prev: { id: (state as any).last_run_id || "" } },
    };
  }

  /** Called by BuildPoller when a watched build completes. Runs post-actions. */
  private async onBuildComplete(info: BuildCompleteInfo): Promise<void> {
    const { build, result, logs } = info;
    const cfg = await this.getActionsConfig();
    this.logAction(t("state.postActionStart", {
      path: build.jobPath,
      build: build.buildNumber ?? 0,
      result,
      n: cfg.post_actions.length,
      size: logs.length,
    }));

    if (!cfg.post_actions.length) {
      this.logAction(t("state.postActionSkipNone", { path: build.jobPath }));
      return;
    }

    const state = await this.actionStore.loadState(build.pipelineId);
    const ctx: ActionContext = {
      trigger: { params: build.triggerParams },
      pipeline_logs: logs,
      state,
      pipeline_params: {},
      env: { ...process.env } as Record<string, string | undefined>,
      pipeline: { name: build.pipelineId.split("/").pop() || build.pipelineId, jobPath: build.jobPath },
      run: { prev: { id: (state as any).last_run_id || "" } },
    };

    this.logAction(t("state.postActionCtx", { path: build.jobPath, params: this.fmtParams(build.triggerParams || {}) }));

    const postResult = await this.actionEngine.executePostActions(cfg.post_actions, ctx);
    if (postResult.ok) {
      (ctx.state as any).last_run_id = String(build.buildNumber ?? "");
      await this.actionStore.saveState(build.pipelineId, ctx.state as any);
      const stateKeys = Object.keys(ctx.state as any);
      this.logAction(t("state.postActionOk", { path: build.jobPath, keys: stateKeys.length ? stateKeys.join(", ") : "(empty)" }));
    } else {
      this.logAction(t("state.postActionFailed", { path: build.jobPath, error: postResult.errors.join("; ") }));
    }
  }

  /** Check if pre-actions are enabled for a given pipeline (by jobPath). */
  async isActionsEnabled(jobPath: string): Promise<boolean> {
    const cfg = await this.getActionsConfig();
    return cfg.pre_enabled_pipelines.includes(jobPath);
  }

  /** Toggle PRE actions only for a pipeline. Returns true if now enabled. */
  async togglePreActions(jobPath: string): Promise<boolean> {
    const cfg = await this.getActionsConfig();
    const idx = cfg.pre_enabled_pipelines.indexOf(jobPath);
    if (idx >= 0) cfg.pre_enabled_pipelines.splice(idx, 1);
    else cfg.pre_enabled_pipelines.push(jobPath);
    await this.actionStore.saveConfig(cfg);
    this.actionsConfig = cfg;
    this.syncEnabledSet();
    this.notifyTree();
    return idx < 0;
  }

  /** Toggle POST actions only for a pipeline. Returns true if now enabled. */
  async togglePostActions(jobPath: string): Promise<boolean> {
    const cfg = await this.getActionsConfig();
    const idx = cfg.post_enabled_pipelines.indexOf(jobPath);
    if (idx >= 0) cfg.post_enabled_pipelines.splice(idx, 1);
    else cfg.post_enabled_pipelines.push(jobPath);
    await this.actionStore.saveConfig(cfg);
    this.actionsConfig = cfg;
    this.syncEnabledSet();
    this.notifyTree();
    return idx < 0;
  }

  /** Batch set PRE actions enabled/disabled for multiple pipelines. */
  async setPreEnabled(jobPaths: string[], enabled: boolean): Promise<void> {
    const cfg = await this.getActionsConfig();
    for (const jp of jobPaths) {
      const idx = cfg.pre_enabled_pipelines.indexOf(jp);
      if (enabled && idx < 0) cfg.pre_enabled_pipelines.push(jp);
      else if (!enabled && idx >= 0) cfg.pre_enabled_pipelines.splice(idx, 1);
    }
    await this.actionStore.saveConfig(cfg);
    this.actionsConfig = cfg;
    this.syncEnabledSet();
    this.notifyTree();
  }

  /** Batch set POST actions enabled/disabled for multiple pipelines. */
  async setPostEnabled(jobPaths: string[], enabled: boolean): Promise<void> {
    const cfg = await this.getActionsConfig();
    for (const jp of jobPaths) {
      const idx = cfg.post_enabled_pipelines.indexOf(jp);
      if (enabled && idx < 0) cfg.post_enabled_pipelines.push(jp);
      else if (!enabled && idx >= 0) cfg.post_enabled_pipelines.splice(idx, 1);
    }
    await this.actionStore.saveConfig(cfg);
    this.actionsConfig = cfg;
    this.syncEnabledSet();
    this.notifyTree();
  }

  /** Get the actions config (cached). */
  async getActionsConfig(): Promise<ActionsConfigFile> {
    if (!this.actionsConfig) {
      this.actionsConfig = await this.actionStore.loadConfig();
      this.syncEnabledSet();
    }
    return this.actionsConfig;
  }

  /** Save actions config and invalidate cache. */
  async saveActionsConfig(cfg: ActionsConfigFile): Promise<void> {
    await this.actionStore.saveConfig(cfg);
    this.actionsConfig = cfg;
    this.syncEnabledSet();
    this.notifyTree();
  }

  private syncEnabledSet(): void {
    this.preEnabledPipelines = new Set(this.actionsConfig?.pre_enabled_pipelines ?? []);
    this.postEnabledPipelines = new Set(this.actionsConfig?.post_enabled_pipelines ?? []);
  }

  /** Synchronous check whether pre-actions are enabled (for tree rendering). */
  isActionsEnabledSync(jobPath: string): boolean {
    return this.preEnabledPipelines.has(jobPath);
  }

  /** Synchronous check if a pipeline is being polled (for tree icon). */
  isPollingSync(jobPath: string): boolean {
    return this.poller.isWatching(jobPath);
  }

  /** Dry-run pre-actions for a pipeline without triggering. Returns rendered params. */
  async dryRunPreActions(
    jobPath: string,
    triggerParams: Record<string, string>
  ): Promise<{ ok: boolean; params: Record<string, string>; errors: string[]; logs: string[] }> {
    const logs: string[] = [];
    const engine = new ActionEngine((msg) => logs.push(msg));
    const cfg = await this.getActionsConfig();
    const state = await this.actionStore.loadState(jobPath);
    const node: TreeNode = {
      id: "dry-run",
      type: "job",
      name: jobPath.split("/").pop() || jobPath,
      parentId: null,
      jobPath,
    };
    const ctx = this.buildActionContext(triggerParams, state, node);
    const result = await engine.executePreActions(cfg.pre_actions, ctx);
    return { ok: result.ok, params: ctx.pipeline_params, errors: result.errors, logs };
  }
}
