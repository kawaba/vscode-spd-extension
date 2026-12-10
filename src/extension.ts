import * as vscode from "vscode";
import { SpdEditorProvider } from "./spdEditorProvider";
import { SpdViewProvider } from "./spdViewProvider";
import { initialJson, LANGS, SPD_MODES, spdConfig, spdModeSetting, suggestSpdUri } from "./webview";

/** 前回選んだ言語を覚えておくキー（globalState） */
const LAST_LANG_KEY = "spd.newFile.lang";

let viewProvider: SpdViewProvider | undefined;
let editorProvider: SpdEditorProvider | undefined;
let modeStatus: vscode.StatusBarItem | undefined;

export function activate(context: vscode.ExtensionContext): void {
    viewProvider = new SpdViewProvider(context);
    editorProvider = new SpdEditorProvider(context);

    // ステータスバーに今の利用モードを出し、クリックで切り替えられるようにする（SPD の画面を見ているときだけ）
    modeStatus = vscode.window.createStatusBarItem("spd.mode", vscode.StatusBarAlignment.Right, 100);
    modeStatus.name = "SPD 利用モード";
    modeStatus.command = "spd.selectMode";
    updateModeStatus();

    context.subscriptions.push(
        modeStatus,
        vscode.window.tabGroups.onDidChangeTabs(updateModeStatus),
        vscode.window.tabGroups.onDidChangeTabGroups(updateModeStatus),
        viewProvider.onDidChangeVisibility(updateModeStatus),
        vscode.window.registerCustomEditorProvider(SpdEditorProvider.viewType, editorProvider, {
            // タブを切り替えても画面（カーソル・アンドゥの履歴）を残す
            webviewOptions: { retainContextWhenHidden: true },
        }),
        vscode.window.registerWebviewViewProvider(SpdViewProvider.viewType, viewProvider, {
            webviewOptions: { retainContextWhenHidden: true },
        }),
        vscode.commands.registerCommand("spd.newFile", (folder?: vscode.Uri) => newSpdFile(context, folder)),
        // 「ファイル → 新しいファイル…」の一覧に「SPD ファイル」と出すためのもの（中身は spd.newFile と同じ）
        vscode.commands.registerCommand("spd.newFileMenu", () => newSpdFile(context)),
        vscode.commands.registerCommand("spd.openView", () =>
            vscode.commands.executeCommand(`${SpdViewProvider.viewType}.focus`)),
        vscode.commands.registerCommand("spd.selectMode", selectMode),
        // 利用モードは画面を開くときに渡すので、変わったら開いている画面を読み込み直す
        vscode.workspace.onDidChangeConfiguration(e => {
            if (e.affectsConfiguration("spd.mode")) {
                applyModeChange();
            }
        }),
        vscode.commands.registerCommand("spd.openFontFolder", () =>
            vscode.commands.executeCommand("revealFileInOS",
                vscode.Uri.joinPath(context.extensionUri, "media", "fonts", "PlemolJPHS-Regular.ttf"))),
    );
}

export async function deactivate(): Promise<void> {
    await viewProvider?.persist();
}

/**
 * 新規 SPD ファイルを作る。言語を選び、空の .spd（JSON）を書いて SPD エディタで開く。
 * エクスプローラーのフォルダーの右クリックから呼ばれたときはそのフォルダーに、それ以外は保存ダイアログで場所を決める。
 */
async function newSpdFile(context: vscode.ExtensionContext, folder?: vscode.Uri): Promise<void> {
    const last = context.globalState.get<string>(LAST_LANG_KEY) ?? spdConfig().lang;
    const items = LANGS
        .map(l => ({ label: l.label, value: l.value as string, picked: l.value === last }))
        .sort((a, b) => Number(b.picked) - Number(a.picked));
    const lang = items.length === 1 ? items[0] : await vscode.window.showQuickPick(items, {
        title: "新規 SPD ファイル",
        placeHolder: "言語を選んでください",
    });
    if (!lang) {
        return;
    }

    let uri: vscode.Uri | undefined;
    if (folder) {
        const name = await vscode.window.showInputBox({
            title: "新規 SPD ファイル",
            prompt: "ファイル名（拡張子 .spd は省略可）",
            value: "spd.spd",
            valueSelection: [0, 3],
            validateInput: v => /^[^\\/:*?"<>|]+$/.test(v.trim()) ? undefined : "ファイル名に使えない文字があります",
        });
        if (!name) {
            return;
        }
        uri = vscode.Uri.joinPath(folder, name.trim());
    } else {
        uri = await vscode.window.showSaveDialog({
            title: "新規 SPD ファイル",
            defaultUri: suggestSpdUri(),
            filters: { "SPD ファイル": ["spd"] },
        });
        if (!uri) {
            return;
        }
    }
    if (!/\.spd$/i.test(uri.path)) {
        uri = uri.with({ path: uri.path + ".spd" });
    }
    if (folder && await exists(uri)) {
        vscode.window.showErrorMessage(`すでにあります: ${uri.fsPath}`);
        return;
    }

    await vscode.workspace.fs.writeFile(uri, Buffer.from(initialJson(lang.value), "utf8"));
    await context.globalState.update(LAST_LANG_KEY, lang.value);
    await vscode.commands.executeCommand("vscode.openWith", uri, SpdEditorProvider.viewType);
}

/** 利用モード（設定 spd.mode）を一覧から選ぶ。ワークスペースの設定で決めてあれば、そちらを書き換える */
async function selectMode(): Promise<void> {
    const cur = spdModeSetting();
    const items = SPD_MODES.map(m => ({
        label: m.label, detail: m.detail, value: m.value as string,
        description: m.value === cur ? "（今のモード）" : "",
    }));
    const pick = await vscode.window.showQuickPick(items, {
        title: "SPD エディタの利用モード",
        placeHolder: "モードを選んでください",
    });
    if (!pick || pick.value === cur) {
        return;
    }
    const cfg = vscode.workspace.getConfiguration("spd");
    const target = cfg.inspect("mode")?.workspaceValue !== undefined
        ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
    await cfg.update("mode", pick.value, target);
}

/**
 * 利用モードが変わったとき。開いている SPD エディタ・SPD ビューを読み込み直して新しいモードにする。
 * 内容は文書・自動保管にあるので消えないが、画面の「元に戻す」の履歴は消える
 */
function applyModeChange(): void {
    updateModeStatus();
    const name = modeLabel();
    const count = (editorProvider?.reloadAll() ?? 0) + (viewProvider?.reload() ?? 0);
    const msg = count > 0
        ? `SPD エディタの利用モードを「${name}」にしました。開いている SPD エディタも切り替えました（画面の「元に戻す」の履歴は消えます）。`
        : `SPD エディタの利用モードを「${name}」にしました。`;
    void vscode.window.showInformationMessage(msg);
}

function modeLabel(): string {
    return SPD_MODES.find(m => m.value === spdModeSetting())?.label ?? "";
}

/** ステータスバーの利用モード。SPD エディタのタブが前面にあるか、SPD ビューが見えているときだけ出す */
function updateModeStatus(): void {
    if (!modeStatus) {
        return;
    }
    const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
    const editorActive = tab?.input instanceof vscode.TabInputCustom && tab.input.viewType === SpdEditorProvider.viewType;
    if (!editorActive && !viewProvider?.visible) {
        modeStatus.hide();
        return;
    }
    const mode = spdModeSetting();
    modeStatus.text = `$(${mode === "exam" ? "lock" : mode === "import" ? "unlock" : "edit"}) SPD: ${modeLabel()}`;
    modeStatus.tooltip = `SPD エディタの利用モード：${modeLabel()}（クリックで切り替え）`;
    // 試験モードは目立つ色にする
    modeStatus.backgroundColor = mode === "exam" ? new vscode.ThemeColor("statusBarItem.warningBackground") : undefined;
    modeStatus.show();
}

async function exists(uri: vscode.Uri): Promise<boolean> {
    try {
        await vscode.workspace.fs.stat(uri);
        return true;
    } catch {
        return false;
    }
}
