/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { Terminal as RawXtermTerminal } from '@xterm/xterm';
import { deepStrictEqual, strictEqual } from 'assert';
import { stub } from 'sinon';
import { DeferredPromise } from '../../../../../../base/common/async.js';
import { upcastPartial } from '../../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../../base/test/common/utils.js';
import { IClipboardService } from '../../../../../../platform/clipboard/common/clipboardService.js';
import { ICommandService } from '../../../../../../platform/commands/common/commands.js';
import { IConfigurationService } from '../../../../../../platform/configuration/common/configuration.js';
import { TestConfigurationService } from '../../../../../../platform/configuration/test/common/testConfigurationService.js';
import { IDialogService } from '../../../../../../platform/dialogs/common/dialogs.js';
import { TestDialogService } from '../../../../../../platform/dialogs/test/common/testDialogService.js';
import { TestInstantiationService } from '../../../../../../platform/instantiation/test/common/instantiationServiceMock.js';
import { NullLogService } from '../../../../../../platform/log/common/log.js';
import { INotificationService } from '../../../../../../platform/notification/common/notification.js';
import { InMemoryStorageService } from '../../../../../../platform/storage/common/storage.js';
import { BrowserLifecycleService } from '../../../../../services/lifecycle/browser/lifecycleService.js';
import { ILifecycleService, ShutdownReason } from '../../../../../services/lifecycle/common/lifecycle.js';
import { TerminalSettingId } from '../../../../../../platform/terminal/common/terminal.js';
import { ITerminalConfigurationService, type ITerminalInstance, type IXtermTerminal } from '../../../../terminal/browser/terminal.js';
import type { ITerminalContributionContext } from '../../../../terminal/browser/terminalExtensions.js';
import { type ITerminalProcessManager, ProcessState } from '../../../../terminal/common/terminal.js';
import { TerminalClipboardContribution } from '../../browser/terminal.clipboard.contribution.js';
import { shouldPasteTerminalText } from '../../browser/terminalClipboard.js';
import { TERMINAL_CLEANUP_PASTE_SESSION_COMMAND, TERMINAL_PASTE_IMAGE_COMMAND } from '../../common/terminalImagePaste.js';

suite('TerminalClipboard', function () {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	suite('image paste session cleanup', () => {
		async function pasteAndDispose(processState: ProcessState, duringWebShutdown = false) {
			const pasted = new DeferredPromise<void>();
			const executeCommand = stub().resolves({ path: '/tmp/paste.png' });
			const process = { processState: ProcessState.Running };
			const context = upcastPartial<ITerminalContributionContext>({
				instance: upcastPartial<ITerminalInstance>({
					instanceId: 1,
					focus() { },
					async preparePathForShell(path) { return path; },
					sendText() { return pasted.complete(); }
				}),
				processManager: upcastPartial<ITerminalProcessManager>(process)
			});
			const services = store.add(new TestInstantiationService());
			const lifecycle = store.add(new BrowserLifecycleService(new NullLogService(), store.add(new InMemoryStorageService())));
			services.set(ILifecycleService, lifecycle);
			services.stub(IClipboardService, {});
			services.stub(IConfigurationService, {});
			services.stub(INotificationService, {});
			services.stub(ITerminalConfigurationService, {});
			services.stub(ICommandService, { executeCommand });
			const contribution = store.add(services.createInstance(TerminalClipboardContribution, context));
			const element = document.createElement('div');
			const raw = upcastPartial<RawXtermTerminal>({ element });
			contribution.xtermOpen(upcastPartial<IXtermTerminal & { raw: RawXtermTerminal }>({ raw }));
			const clipboardData = new DataTransfer();
			clipboardData.items.add(new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], 'shot.png', { type: 'image/png' }));
			element.dispatchEvent(new ClipboardEvent('paste', { clipboardData }));
			await pasted.p;
			const disposeTerminal = () => {
				process.processState = processState;
				contribution.dispose();
			};
			if (duringWebShutdown) {
				let reason: ShutdownReason | undefined;
				store.add(lifecycle.onWillShutdown(e => {
					reason = e.reason;
					disposeTerminal();
				}));
				await lifecycle.shutdown();
				strictEqual(reason, ShutdownReason.QUIT);
				strictEqual(lifecycle.willShutdown, true);
			} else {
				disposeTerminal();
			}
			return executeCommand.args;
		}

		test('preserves pasted files when a running terminal detaches during window reload', async () => {
			const calls = await pasteAndDispose(ProcessState.Running);
			deepStrictEqual(calls.map(([id]) => id), [TERMINAL_PASTE_IMAGE_COMMAND]);
		});

		test('preserves pasted files when web shutdown marks the terminal killed by the user', async () => {
			const calls = await pasteAndDispose(ProcessState.KilledByUser, true);
			deepStrictEqual(calls.map(([id]) => id), [TERMINAL_PASTE_IMAGE_COMMAND]);
		});

		test('cleans the terminal session after the shell exits or is killed', async () => {
			for (const state of [ProcessState.KilledByProcess, ProcessState.KilledByUser]) {
				const calls = await pasteAndDispose(state);
				deepStrictEqual(calls.map(([id]) => id), [TERMINAL_PASTE_IMAGE_COMMAND, TERMINAL_CLEANUP_PASTE_SESSION_COMMAND]);
				deepStrictEqual(calls[1][1], { sessionId: calls[0][1].sessionId });
			}
		});
	});

	suite('shouldPasteTerminalText', () => {
		let instantiationService: TestInstantiationService;
		let configurationService: TestConfigurationService;

		setup(async () => {
			instantiationService = store.add(new TestInstantiationService());
			configurationService = new TestConfigurationService({
				[TerminalSettingId.EnableMultiLinePasteWarning]: 'auto'
			});
			instantiationService.stub(IConfigurationService, configurationService);
			instantiationService.stub(IDialogService, new TestDialogService(undefined, { result: { confirmed: false } }));
		});

		function setConfigValue(value: unknown) {
			configurationService = new TestConfigurationService({
				[TerminalSettingId.EnableMultiLinePasteWarning]: value
			});
			instantiationService.stub(IConfigurationService, configurationService);
		}

		test('Single line string', async () => {
			strictEqual(await instantiationService.invokeFunction(shouldPasteTerminalText, 'foo', undefined), true);

			setConfigValue('always');
			strictEqual(await instantiationService.invokeFunction(shouldPasteTerminalText, 'foo', undefined), true);

			setConfigValue('never');
			strictEqual(await instantiationService.invokeFunction(shouldPasteTerminalText, 'foo', undefined), true);
		});
		test('Single line string with trailing new line', async () => {
			strictEqual(await instantiationService.invokeFunction(shouldPasteTerminalText, 'foo\n', undefined), true);

			setConfigValue('always');
			strictEqual(await instantiationService.invokeFunction(shouldPasteTerminalText, 'foo\n', undefined), false);

			setConfigValue('never');
			strictEqual(await instantiationService.invokeFunction(shouldPasteTerminalText, 'foo\n', undefined), true);
		});
		test('Multi-line string', async () => {
			strictEqual(await instantiationService.invokeFunction(shouldPasteTerminalText, 'foo\nbar', undefined), false);

			setConfigValue('always');
			strictEqual(await instantiationService.invokeFunction(shouldPasteTerminalText, 'foo\nbar', undefined), false);

			setConfigValue('never');
			strictEqual(await instantiationService.invokeFunction(shouldPasteTerminalText, 'foo\nbar', undefined), true);
		});
		test('Bracketed paste mode', async () => {
			strictEqual(await instantiationService.invokeFunction(shouldPasteTerminalText, 'foo\nbar', true), true);

			setConfigValue('always');
			strictEqual(await instantiationService.invokeFunction(shouldPasteTerminalText, 'foo\nbar', true), false);

			setConfigValue('never');
			strictEqual(await instantiationService.invokeFunction(shouldPasteTerminalText, 'foo\nbar', true), true);
		});
		test('Legacy config', async () => {
			setConfigValue(true); // 'auto'
			strictEqual(await instantiationService.invokeFunction(shouldPasteTerminalText, 'foo\nbar', undefined), false);
			strictEqual(await instantiationService.invokeFunction(shouldPasteTerminalText, 'foo\nbar', true), true);

			setConfigValue(false); // 'never'
			strictEqual(await instantiationService.invokeFunction(shouldPasteTerminalText, 'foo\nbar', true), true);
		});
		test('Invalid config', async () => {
			setConfigValue(123);
			strictEqual(await instantiationService.invokeFunction(shouldPasteTerminalText, 'foo\nbar', undefined), false);
			strictEqual(await instantiationService.invokeFunction(shouldPasteTerminalText, 'foo\nbar', true), true);
		});
	});
});
