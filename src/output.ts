import * as vscode from 'vscode';

/** A timestamped line in the output channel, naming the source it concerns. */
export function appendLog(output: vscode.OutputChannel, message: string, source?: vscode.Uri): void {
	output.appendLine(`${new Date().toISOString()} ${message}${source ? `: ${source.fsPath}` : ''}`);
}

export function describeError(error: unknown): string { return error instanceof Error ? error.message : String(error); }
