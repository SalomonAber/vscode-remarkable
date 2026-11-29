import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';
import { McpPdfService, type McpWorkspace } from './mcp-pdf';
import { stopRunningRenderers } from './renderer';

const CONFIG_ENVIRONMENT_VARIABLE = 'REMARKABLE_PREVIEW_MCP_CONFIG';

export const SERVER_INSTRUCTIONS = 'Use the view_remarkable_pdf tool whenever you need to read, view, summarize, or search the contents of a reMarkable .rmdoc notebook. '
	+ 'A .rmdoc is a zip bundle of proprietary binary stroke data that cannot be read by unzipping it or inspecting its files; '
	+ 'do not extract or parse the archive yourself. The tool renders the notebook and returns it as a PDF.';

export const VIEW_TOOL_DESCRIPTION = 'Use this to read or view the contents of any reMarkable .rmdoc notebook in the workspace. '
	+ '.rmdoc bundles hold proprietary stroke data that cannot be read by unzipping; always use this tool instead of extracting the archive. '
	+ 'Returns the rendered notebook as an application/pdf resource.';

const configurationSchema = z.object({
	cacheDirectory: z.string().min(1),
	version: z.string().min(1),
	workspaces: z.array(z.object({
		root: z.string().min(1),
		remderPath: z.string().min(1),
		renderTimeoutMs: z.number().positive(),
	})),
});

export interface McpServerConfiguration {
	cacheDirectory: string;
	version: string;
	workspaces: McpWorkspace[];
}

export function createMcpServer(configuration: McpServerConfiguration): McpServer {
	const pdfs = new McpPdfService(configuration.cacheDirectory, configuration.workspaces);
	const server = new McpServer(
		{ name: 'remarkable-preview', version: configuration.version },
		{ instructions: SERVER_INSTRUCTIONS },
	);
	server.registerTool('view_remarkable_pdf', {
		title: 'View reMarkable PDF',
		description: VIEW_TOOL_DESCRIPTION,
		inputSchema: z.object({
			path: z.string().min(1).describe('Absolute, file URI, or workspace-relative path to a .rmdoc document.'),
		}),
		annotations: {
			readOnlyHint: true,
			idempotentHint: true,
			openWorldHint: false,
		},
	}, async ({ path }) => {
		const pdf = await pdfs.render(path);
		return {
			content: [{
				type: 'resource',
				resource: {
					uri: pdf.uri,
					mimeType: 'application/pdf',
					blob: Buffer.from(pdf.bytes).toString('base64'),
				},
			}],
		};
	});
	return server;
}

export function readConfiguration(environment: NodeJS.ProcessEnv = process.env): McpServerConfiguration {
	const serialized = environment[CONFIG_ENVIRONMENT_VARIABLE];
	if (!serialized) {
		throw new Error(`${CONFIG_ENVIRONMENT_VARIABLE} is not set.`);
	}
	return configurationSchema.parse(JSON.parse(serialized));
}

/**
 * Renderers run in their own process groups, so nothing takes them down with this
 * process. Stopped on every way out: the client closing stdin (the transport closes,
 * but a running render would keep the process alive until it timed out), a
 * termination signal (which would otherwise end Node without running any of this),
 * and an ordinary exit.
 */
function stopRenderersOnShutdown(): void {
	process.stdin.once('end', stopRunningRenderers);
	process.stdin.once('close', stopRunningRenderers);
	process.once('exit', stopRunningRenderers);
	for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
		process.once(signal, () => {
			stopRunningRenderers();
			// Raised again with the default disposition, so the exit status still reports it.
			process.kill(process.pid, signal);
		});
	}
}

if (require.main === module) {
	try {
		const configuration = readConfiguration();
		stopRenderersOnShutdown();
		serveStdio(() => createMcpServer(configuration), {
			onerror: error => console.error(`reMarkable Preview MCP: ${error.message}`),
		});
	} catch (error) {
		console.error(`reMarkable Preview MCP could not start: ${error instanceof Error ? error.message : String(error)}`);
		process.exitCode = 1;
	}
}
