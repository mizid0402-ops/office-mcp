import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Endpoint } from "./endpoint.js";

// Both scripts use .NET only: modules with script files do not load where running scripts is disabled.
const protectedData = `
$ErrorActionPreference = 'Stop'
[void][Reflection.Assembly]::LoadWithPartialName('System.Security')
$scope = [Security.Cryptography.DataProtectionScope]::CurrentUser
$utf8 = New-Object Text.UTF8Encoding $false
`;

// Text reaches the window through environment variables, which unlike the command line and stdin keep Chinese intact.
const promptScript = `${protectedData}
[void][Reflection.Assembly]::LoadWithPartialName('System.Windows.Forms')
[void][Reflection.Assembly]::LoadWithPartialName('System.Drawing')
$form = New-Object Windows.Forms.Form
$form.Text = $env:OFFICE_KEY_TITLE
$form.Font = New-Object Drawing.Font 'Microsoft YaHei UI', 9
$form.ClientSize = New-Object Drawing.Size 420, 150
$form.FormBorderStyle = 'FixedDialog'; $form.MaximizeBox = $false; $form.MinimizeBox = $false
$form.StartPosition = 'CenterScreen'; $form.TopMost = $true
$label = New-Object Windows.Forms.Label
$label.Text = $env:OFFICE_KEY_LABEL; $label.SetBounds(16, 14, 388, 44)
$box = New-Object Windows.Forms.TextBox
$box.UseSystemPasswordChar = $true; $box.SetBounds(16, 64, 388, 26)
$save = New-Object Windows.Forms.Button
$save.Text = $env:OFFICE_KEY_SAVE; $save.SetBounds(228, 106, 84, 28); $save.DialogResult = 'OK'
$cancel = New-Object Windows.Forms.Button
$cancel.Text = $env:OFFICE_KEY_CANCEL; $cancel.SetBounds(320, 106, 84, 28); $cancel.DialogResult = 'Cancel'
$form.Controls.AddRange(@($label, $box, $save, $cancel))
if ($env:OFFICE_KEY_CLEAR) {
  $clear = New-Object Windows.Forms.Button
  $clear.Text = $env:OFFICE_KEY_CLEAR; $clear.SetBounds(16, 106, 110, 28); $clear.DialogResult = 'Abort'
  $form.Controls.Add($clear)
}
$form.AcceptButton = $save; $form.CancelButton = $cancel
$form.Add_Shown({ $form.Hide(); $form.Show(); $form.Activate(); $box.Focus() })
$answer = $form.ShowDialog()
$text = $box.Text.Trim()
if ($answer -eq 'Abort') { [Console]::Out.Write('clear') }
elseif ($answer -eq 'OK' -and $text) {
  [Console]::Out.Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect($utf8.GetBytes($text), $null, $scope)))
}`;

const protectScript = `${protectedData}
$bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())
[Console]::Out.Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect($bytes, $null, $scope)))`;

const revealScript = `${protectedData}
$bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())
[Console]::Out.Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, $scope)))`;

export type Shell = (script: string, options: { env?: Record<string, string>; input?: string }) => Promise<string>;

const powershell: Shell = (script, { env, input = "" }) => new Promise((resolve, reject) => {
  if (process.platform !== "win32") return reject(new Error("填写 Key 的窗口仅支持 Windows，请使用环境变量"));
  const child = spawn(join(process.env.SystemRoot ?? "C:\\Windows", "System32\\WindowsPowerShell\\v1.0\\powershell.exe"),
    ["-NoProfile", "-STA", "-Command", script],
    { windowsHide: true, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...env } });
  let stdout = "", stderr = "";
  child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr = (stderr + chunk).slice(-500); });
  child.stdin.on("error", () => {});
  child.on("error", reject);
  child.on("close", code => code === 0 ? resolve(stdout.trim()) : reject(new Error(stderr.trim() || `PowerShell 退出码 ${code}`)));
  child.stdin.end(input);
});

type Saved = Record<string, { base_url: string; secret: string }>;

/** API keys typed into a local window, encrypted by Windows for the current user. */
export class KeyStore {
  private readonly path: string;
  private readonly open = new Set<string>();

  constructor(private readonly dataDir: string, private readonly shell: Shell = powershell) {
    this.path = join(dataDir, "keys.json");
  }

  private load(): Saved {
    try {
      return JSON.parse(readFileSync(this.path, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw new Error("keys.json 无法读取，请删除后重新填写 Key", { cause: error });
    }
  }

  /** A saved key belongs to one address, so changing the address never sends it somewhere else. */
  private secret(endpoint: Endpoint) {
    const saved = this.load()[endpoint.id];
    return saved && saved.base_url === endpoint.baseUrl ? saved.secret : undefined;
  }

  has(endpoint: Endpoint) {
    return this.secret(endpoint) !== undefined;
  }

  async read(endpoint: Endpoint): Promise<string | undefined> {
    const secret = this.secret(endpoint);
    if (secret === undefined) return;
    try {
      return Buffer.from(await this.shell(revealScript, { input: secret }), "base64").toString("utf8");
    } catch (error) {
      throw new Error(`${endpoint.name} 的 Key 无法解密，请重新填写`, { cause: error });
    }
  }

  private store(id: string, entry: Saved[string] | undefined) {
    const { [id]: _, ...others } = this.load();
    const saved: Saved = entry ? { ...others, [id]: entry } : others;
    mkdirSync(this.dataDir, { recursive: true });
    writeFileSync(`${this.path}.tmp`, `${JSON.stringify(saved, null, 2)}\n`, { mode: 0o600 });
    renameSync(`${this.path}.tmp`, this.path);
  }

  /** The key goes to the encryption through stdin, never the command line. */
  async save(endpoint: Endpoint, key: string) {
    const secret = await this.shell(protectScript, { input: Buffer.from(key, "utf8").toString("base64") });
    if (!secret) throw new Error(`${endpoint.name} 的 Key 保存失败`);
    this.store(endpoint.id, { base_url: endpoint.baseUrl, secret });
  }

  forget(id: string) {
    if (this.load()[id]) this.store(id, undefined);
  }

  /** Resolves once the user closes the window. */
  async prompt(endpoint: Endpoint): Promise<"saved" | "cleared" | "cancelled" | "already_open"> {
    if (this.open.has(endpoint.id)) return "already_open";
    this.open.add(endpoint.id);
    try {
      const answer = await this.shell(promptScript, { env: {
        OFFICE_KEY_TITLE: `办公室 · ${endpoint.name} 的 API Key`,
        OFFICE_KEY_LABEL: `用于 ${new URL(endpoint.baseUrl).host}\n加密保存在本机`,
        OFFICE_KEY_SAVE: "保存", OFFICE_KEY_CANCEL: "取消", OFFICE_KEY_CLEAR: this.has(endpoint) ? "清除 Key" : "",
      } });
      if (!answer) return "cancelled";
      this.store(endpoint.id, answer === "clear" ? undefined : { base_url: endpoint.baseUrl, secret: answer });
      return answer === "clear" ? "cleared" : "saved";
    } finally {
      this.open.delete(endpoint.id);
    }
  }
}
