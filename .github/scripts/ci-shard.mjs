import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';

export const GO_CORE_DEFAULT_WEIGHT = 1.5;
export const VITEST_FILE_OVERHEAD = 1.2;
export const VITEST_DEFAULT_TEST_WEIGHT = 0.3;
export const RENDERER_SMOKE_DEFAULT_WEIGHT = 4.0;

export const DEDICATED_STORAGE_DIRECT_SHARDS = new Set([
  './internal/storage/sqlite',
  './internal/service/chat',
]);

export const GO_CORE_WEIGHTS = {
  './internal/cli': 89.7,
  './internal/adapters/chatdriver/acp': 80.5,
  './internal/httpd/controllers': 78.8,
  './e2e': 69.3,
  './internal/service/agentauth': 52.9,
  './internal/adapters/chatdriver/persistenthost': 48.5,
  './internal/adapters/agent/stakpak': 47.7,
  './internal/service/orchestratorevent': 47.5,
  './internal/service/project': 42.3,
  './internal/httpd/apispec/specgen': 38.1,
  './internal/adapters/agent/deepseekharness': 37.2,
  './internal/service/sessionimport': 35.4,
  './internal/daemon': 34.5,
  './internal/adapters/agent/codewhale': 34.0,
  './internal/service/sessionsearch': 31.3,
  './internal/adapters/agent/opencode': 31.2,
  './internal/httpd': 31.0,
  './internal/adapters/workspace/gitworktree': 28.8,
  './internal/review': 28.7,
  './internal/observe/usage': 25.0,
  './internal/mcpserver': 24.4,
  './internal/adapters/agent/kimi': 23.5,
  './internal/service/usage': 23.4,
  './internal/adapters/runtime/conpty': 22.6,
  './internal/adapters/agent/droid': 20.0,
  './internal/service/agent': 18.0,
  './internal/service/session': 16.7,
  './internal/adapters/chatdriver/opencodev2acp': 16.2,
  './internal/observe/activity': 13.8,
  './internal/domain': 11.9,
  './internal/attribution': 11.6,
  './internal/adapters/agent/modelcatalog': 11.4,
  './internal/adapters/systemexec': 10.5,
  './internal/adapters/chatdriver/codexappserver': 10.0,
  './internal/adapters/agent/cline': 9.1,
  './pkg/handoffnote': 9.1,
  './internal/service/shellterm': 9.0,
  './internal/mobilebridge': 8.7,
  './internal/nativetransfer': 8.7,
  './internal/adapters/agent/opencodev2': 8.6,
  './internal/adapters/agent/openinterpreter': 8.3,
  './internal/lifecycle': 8.2,
  './internal/sessionmove': 7.8,
  './internal/integration': 7.7,
  './internal/terminal': 7.3,
  './internal/adapters/agent/codewhalestore': 7.2,
  './internal/adapters/agent/mastracode': 7.2,
  './internal/adapters/runtime/tmux': 7.1,
  './internal/service/systeminstall': 6.8,
  './internal/adapters/chatdriver/bridgeacp': 6.7,
  './internal/service/computeruse': 6.5,
  './internal/previewserver': 6.1,
  './internal/devimport': 5.7,
  './internal/service/automation': 5.7,
  './internal/artifactversions': 5.5,
  './internal/observe/sentryobs': 5.4,
};

export const VITEST_WEIGHTS = {
  'src/renderer/components/chat/ChatWorkspace.test.tsx': 87.5,
  'src/renderer/components/AutomationsView.test.tsx': 56.3,
  'src/renderer/components/CreateProjectFlow.test.tsx': 49.4,
  'src/renderer/components/FooterDevicesMenu.test.tsx': 42.8,
  'src/renderer/components/CloudProjectSettingsForm.test.tsx': 42.5,
  'src/renderer/components/SessionInspector.test.tsx': 39.5,
  'src/renderer/components/settings/HarnessSettingsSection.test.tsx': 38.3,
  'src/renderer/components/chat/ChatComposer.test.tsx': 32.4,
  'src/renderer/components/Sidebar.test.tsx': 29.4,
  'src/renderer/components/chat/CloudSessionChatSurface.test.tsx': 28.4,
  'src/renderer/components/SessionView.test.tsx': 27.1,
  'src/renderer/components/ArtifactsView.test.tsx': 26.1,
  'src/renderer/components/TaskComposer.test.tsx': 22.3,
  'src/renderer/components/CommandPalette.test.tsx': 19.2,
  'src/renderer/components/SessionView.remote.test.tsx': 16.7,
  'scripts/mac-differential-v2-updater.test.mjs': 15.3,
  'src/renderer/components/settings/ComputerUseSection.test.tsx': 14.9,
  'src/renderer/components/ProjectSettingsEditor.test.tsx': 14.3,
  'src/renderer/hooks/useSessionWorkspaceFiles.network.test.ts': 14.3,
  'src/renderer/components/GlobalSettingsForm.test.tsx': 14.0,
  'src/renderer/components/chat/TurnSettingsBar.test.tsx': 13.7,
  'src/renderer/components/HarnessUpdateNotice.test.tsx': 13.6,
  'src/renderer/components/ProjectSettingsForm.test.tsx': 13.0,
  'src/renderer/components/SessionArtifactsView.test.tsx': 13.0,
  'src/renderer/components/DevicePanel.test.tsx': 12.6,
  'src/renderer/components/diffs/WorkspaceReviewPane.test.tsx': 12.0,
  'src/renderer/lib/chat-media-warm.test.ts': 11.0,
  'src/renderer/components/ThreadsView.test.tsx': 10.9,
  'src/renderer/components/BrowserPanel.test.tsx': 10.2,
  'src/renderer/components/SettingsDialog.test.tsx': 10.2,
  'src/renderer/hooks/useBrowserView.test.tsx': 10.0,
  'src/renderer/components/chat/IndependentSideChatDelivery.test.tsx': 9.5,
  'src/renderer/components/chat/ChatWorkspaceWorkerUpdates.test.tsx': 9.1,
  'src/renderer/components/SessionsBoard.test.tsx': 8.9,
  'src/renderer/components/chat/AgentSwitchPicker.test.tsx': 8.8,
  'src/renderer/test/shell-new-session-shortcut.test.tsx': 8.8,
  'src/renderer/components/chat/IndependentSideOpening.test.tsx': 8.5,
  'src/renderer/components/settings/harness/HarnessLoginPanel.test.tsx': 8.5,
  'src/renderer/hooks/useSessionScmSummary.test.tsx': 8.4,
  'scripts/mac-differential-v2.test.mjs': 8.1,
  'src/renderer/components/chat/SideCloseRecovery.test.tsx': 8.1,
  'src/renderer/components/chat/useDictation.test.tsx': 8.1,
  'src/renderer/hooks/useWorkspaceQuery.remote.test.tsx': 8.1,
  'src/renderer/components/ShareArtifactPopover.test.tsx': 8.0,
  'src/renderer/components/cloud-workspace/CloudWorkspaceExplorer.test.tsx': 8.0,
  'src/renderer/components/chat/ChatQueuedAttachments.test.tsx': 7.8,
  'src/renderer/components/projectbots/NewOrchestratorOnboarding.test.tsx': 7.4,
  'src/renderer/components/artifact-comments/ArtifactCommentsMedia.test.tsx': 7.3,
  'src/main/remote-proxy.test.ts': 7.2,
  'src/renderer/components/chat/ChatSteer.test.tsx': 7.1,
  'src/renderer/components/chat/CloudSessionChatSurface.asides.test.tsx': 6.9,
  'src/renderer/hooks/useSessionInterfaceTransition.test.tsx': 6.9,
  'src/renderer/components/NotificationCenter.test.tsx': 6.5,
  'src/renderer/hooks/useConversation.test.tsx': 6.4,
  'src/main/browser-view-host.test.ts': 6.1,
  'src/main/user-browser.test.ts': 6.0,
  'src/main/render-check.test.ts': 5.9,
  'src/renderer/components/chat/ChatComposer.optimistic.test.tsx': 5.9,
  'src/renderer/components/settings/AgentAccountsSection.test.tsx': 5.6,
  'src/renderer/hooks/useWorkspaceQuery.test.tsx': 5.6,
  'src/renderer/components/CloneRepositoryDialog.test.ts': 5.3,
  'src/renderer/components/MoveSessionDialog.test.tsx': 5.3,
  'src/renderer/components/ShareSessionDialog.test.tsx': 5.1,
  'src/renderer/components/settings/KeyboardShortcutsSettingsDialog.test.tsx': 5.1,
  'src/renderer/components/SidebarV2.test.tsx': 4.8,
  'src/renderer/components/chat/ChatMarkdown.test.tsx': 4.8,
  'src/renderer/components/settings/harness/HarnessConnectorsPanel.test.tsx': 4.8,
  'src/main/browser-profile-import.test.ts': 4.6,
  'src/renderer/components/CoderTemplateOptions.test.tsx': 4.5,
  'src/browser-extension/executor.test.ts': 4.4,
  'src/renderer/components/chat/ChatWorkspaceProviderState.test.tsx': 4.4,
  'src/main/cloud-folder-push.test.ts': 4.3,
  'src/renderer/components/ShareSessionDialog.people.test.tsx': 4.3,
  'src/renderer/components/XtermTerminal.test.tsx': 4.3,
  'src/renderer/components/chat/ChatComposer.mentions.test.tsx': 4.3,
  'src/renderer/components/chat/ChatWorkspaceRetry.test.tsx': 4.2,
  'src/renderer/components/CloudWorkspaceCard.test.tsx': 4.1,
  'src/renderer/components/chat/RenderFrame.test.tsx': 4.1,
  'src/renderer/components/chat/MarkdownFrontmatterPreview.test.tsx': 4.0,
  'src/renderer/components/cloud-workspace/CloudWorkspaceReviewPane.test.tsx': 4.0,
  'src/renderer/components/CloudSessionStartupError.test.tsx': 3.9,
  'src/renderer/components/SessionFileExplorer.test.tsx': 3.9,
  'src/renderer/components/SettingsDialog.integration.test.tsx': 3.9,
  'src/renderer/components/artifact-comments/LocalArtifactComments.test.tsx': 3.9,
  'src/renderer/components/teams/PeopleField.test.tsx': 3.9,
  'src/main/lent-links.test.ts': 3.8,
  'src/renderer/components/settings/ConnectorsSection.test.tsx': 3.8,
  'src/renderer/components/ArtifactFileView.test.tsx': 3.7,
  'src/renderer/components/WorkspaceDiffView.test.tsx': 3.6,
  'src/renderer/components/LinkPreviewCard.test.tsx': 3.5,
  'src/renderer/components/artifact-comments/ArtifactComments.test.tsx': 3.5,
  'src/renderer/lib/api-error-ownership.test.ts': 3.5,
  'src/renderer/lib/telemetry.init.test.ts': 3.5,
  'src/renderer/components/ConnectMobileModal.test.tsx': 3.4,
  'src/renderer/components/TabMenuParity.test.tsx': 3.3,
  'src/renderer/components/settings/AgentModelCombobox.test.tsx': 3.3,
  'src/renderer/components/settings/SecretsSection.test.tsx': 3.3,
  'src/renderer/hooks/useConversationPromptSuggestion.test.tsx': 3.3,
  'src/renderer/components/WindowTitlebar.test.tsx': 3.2,
  'src/renderer/hooks/useCloudPromptSuggestion.test.tsx': 3.2,
  'src/renderer/components/chat/ChatWorkspaceRollback.test.tsx': 3.1,
  'src/renderer/components/settings/BrowserProfilesSection.test.tsx': 3.1,
  'src/renderer/components/chat/TurnChangedFiles.test.tsx': 3.0,
  'src/renderer/components/cloud-suggestions/__tests__/CloudSuggestionsHost.test.tsx': 3.0,
  'src/renderer/lib/host-move.test.ts': 3.0,
};

export const RENDERER_SMOKE_WEIGHTS = {
  'e2e/files-ask-in-chat.spec.ts': 53.3,
  'e2e/session-switch-held.spec.ts': 50.0,
  'e2e/background-tasks.spec.ts': 41.5,
  'e2e/smoke-t0.spec.ts': 36.6,
  'e2e/titlebar-alignment.spec.ts': 36.2,
  'e2e/new-task-focus.spec.ts': 32.5,
  'e2e/chat-prompt-suggestion.spec.ts': 31.0,
  'e2e/chat-turn-settle.spec.ts': 30.5,
  'e2e/files-narrow-inspector.spec.ts': 28.8,
  'e2e/cross-platform-focus.spec.ts': 28.5,
  'e2e/topbar-controls.spec.ts': 28.2,
  'e2e/updates-settings.spec.ts': 25.1,
  'e2e/inspector-width-recovery.spec.ts': 21.4,
  'e2e/chat-scroll-overflow.spec.ts': 19.8,
  'e2e/chat-provider-switch.spec.ts': 19.2,
  'e2e/window-transparency-overlap.spec.ts': 18.4,
  'e2e/files-image-review.spec.ts': 17.0,
  'e2e/clone-recovery.spec.ts': 16.4,
  'e2e/chat-excerpt-snapshots.spec.ts': 16.0,
  'e2e/workspace-root-import.spec.ts': 15.3,
  'e2e/chat-question-dock-overflow.spec.ts': 14.8,
  'e2e/cloud-review-persistence.spec.ts': 14.5,
  'e2e/btw-command.spec.ts': 13.1,
  'e2e/chat-app-links.spec.ts': 13.1,
  'e2e/remote-host-retry.spec.ts': 13.0,
  'e2e/chat-render-wrap.spec.ts': 12.8,
  'e2e/chat-message-overflow.spec.ts': 12.7,
  'e2e/media-preview.spec.ts': 11.7,
  'e2e/chat-composer-history.spec.ts': 11.6,
  'e2e/chat-usage-limit.spec.ts': 11.3,
  'e2e/chat-question-history.spec.ts': 11.1,
  'e2e/clone-preparation-lifecycle.spec.ts': 10.8,
  'e2e/chat-queued-attachments.spec.ts': 10.7,
  'e2e/chat-attachment-open.spec.ts': 10.1,
  'e2e/chat-render-actions.spec.ts': 10.1,
  'e2e/cloud-model-catalog.spec.ts': 9.9,
  'e2e/new-chat-handoff.spec.ts': 9.6,
  'e2e/chat-find-from-terminal.spec.ts': 9.4,
  'e2e/chat-contrast.spec.ts': 9.3,
  'e2e/files-multi-feedback.spec.ts': 9.1,
  'e2e/chat-continue.spec.ts': 8.8,
  'e2e/session-terminal-focus.spec.ts': 8.8,
  'e2e/chat-retry.spec.ts': 8.2,
  'e2e/chat-composer-text-selection.spec.ts': 8.0,
  'e2e/chat-usage-limit-switch.spec.ts': 7.5,
  'e2e/button-cascade.spec.ts': 6.6,
  'e2e/files-large-review.spec.ts': 6.2,
  'e2e/content-text-selection.spec.ts': 6.0,
  'e2e/navigation-gestures.spec.ts': 5.8,
  'e2e/browser-address-centering.spec.ts': 5.5,
  'e2e/shared-composer-layout.spec.ts': 5.5,
  'e2e/smoke-board.spec.ts': 5.3,
  'e2e/smoke-datadir.spec.ts': 5.1,
  'e2e/chat-interface-refusal.spec.ts': 5.0,
  'e2e/chat-row-chevron-click.spec.ts': 4.7,
  'e2e/smoke-projects.spec.ts': 4.2,
  'e2e/model-menu-scroll.spec.ts': 3.7,
  'e2e/resize-clamp.spec.ts': 3.5,
  'e2e/duplicate-project-import.spec.ts': 3.2,
  'e2e/smoke-terminal.spec.ts': 3.0,
  'e2e/smoke-notifications.spec.ts': 2.7,
  'e2e/smoke-sessions.spec.ts': 2.6,
  'e2e/artifact-find.spec.ts': 1.3,
  'e2e/chat-math-copy.spec.ts': 1.1,
};

export function partitionByWeight(items, shardCount, weightOf, keyOf = String) {
  if (!Number.isInteger(shardCount) || shardCount < 1) {
    throw new RangeError(`shardCount must be a positive integer, got ${shardCount}`);
  }
  const entries = items.map((item, index) => {
    const key = keyOf(item);
    const weight = weightOf(key, item);
    return { item, key, weight: Number.isFinite(weight) && weight >= 0 ? weight : 0, index };
  });
  entries.sort((a, b) => b.weight - a.weight || (a.key < b.key ? -1 : a.key > b.key ? 1 : a.index - b.index));

  const loads = new Array(shardCount).fill(0);
  const buckets = Array.from({ length: shardCount }, () => []);
  for (const entry of entries) {
    let target = 0;
    for (let i = 1; i < shardCount; i++) {
      if (loads[i] < loads[target]) target = i;
    }
    buckets[target].push(entry.item);
    loads[target] += entry.weight;
  }
  return buckets;
}

export function selectShard(items, shardIndex, shardCount, weightOf, keyOf = String) {
  if (!Number.isInteger(shardIndex) || shardIndex < 0 || shardIndex >= shardCount) {
    throw new RangeError(`shardIndex ${shardIndex} out of range [0, ${shardCount})`);
  }
  return partitionByWeight(items, shardCount, weightOf, keyOf)[shardIndex];
}

function goPackageRelative(pkg, modulePath) {
  if (!modulePath) return pkg;
  if (pkg === modulePath) return '.';
  if (pkg.startsWith(`${modulePath}/`)) return `./${pkg.slice(modulePath.length + 1)}`;
  return pkg;
}

export function selectGoCoreShard(packages, shardIndex, shardCount, modulePath = '') {
  return selectShard(
    packages,
    shardIndex,
    shardCount,
    key => GO_CORE_WEIGHTS[key] ?? GO_CORE_DEFAULT_WEIGHT,
    pkg => goPackageRelative(pkg, modulePath),
  );
}

export function selectVitestShard(items, shardIndex, shardCount, relPathOf = String) {
  return selectShard(
    items,
    shardIndex,
    shardCount,
    key => (VITEST_WEIGHTS[key] ?? VITEST_DEFAULT_TEST_WEIGHT) + VITEST_FILE_OVERHEAD,
    relPathOf,
  );
}

const PLAYWRIGHT_TEST_FILE = /\.(spec|test)\.[cm]?[jt]sx?$/;

export function listRendererSmokeSpecs(frontendDir) {
  const e2eDir = join(frontendDir, 'e2e');
  const found = [];
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (PLAYWRIGHT_TEST_FILE.test(entry.name)) {
        found.push(relative(frontendDir, full).replaceAll('\\', '/'));
      }
    }
  };
  walk(e2eDir);
  return found.sort();
}

export function selectRendererSmokeShard(specs, shardIndex, shardCount) {
  return selectShard(
    specs,
    shardIndex,
    shardCount,
    key => RENDERER_SMOKE_WEIGHTS[key] ?? RENDERER_SMOKE_DEFAULT_WEIGHT,
  );
}

export function playwrightExactFileFilter(relPath) {
  const escaped = relPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return `(^|/)${escaped}$`;
}

export function selectStorageOtherPackages(storagePackages) {
  const packages = storagePackages.split(/\s+/).filter(Boolean);
  if (packages.join(' ') !== storagePackages) {
    throw new Error('storage packages must be separated by single spaces, or the dedicated jobs skip theirs');
  }
  return packages.filter(pkg => !DEDICATED_STORAGE_DIRECT_SHARDS.has(pkg));
}

function main(argv) {
  const [command, ...rest] = argv;
  if (command === 'go-core') {
    const shard = Number(rest[0]);
    const total = Number(rest[1]);
    const modulePath = rest[2] ?? '';
    const packages = readFileSync(0, 'utf8').split('\n').map(line => line.trim()).filter(Boolean);
    const selected = selectGoCoreShard(packages, shard, total, modulePath);
    if (selected.length > 0) process.stdout.write(`${selected.join('\n')}\n`);
    return;
  }
  if (command === 'renderer-smoke') {
    const shard = Number(rest[0]);
    const total = Number(rest[1]);
    const frontendDir = rest[2] ?? process.cwd();
    const specs = listRendererSmokeSpecs(frontendDir);
    if (specs.length === 0) {
      console.error('no renderer smoke specs found');
      process.exit(1);
    }
    const selected = selectRendererSmokeShard(specs, shard - 1, total);
    if (selected.length === 0) {
      console.error(`empty renderer smoke shard ${shard}/${total}`);
      process.exit(1);
    }
    process.stdout.write(`${selected.map(playwrightExactFileFilter).join('\n')}\n`);
    return;
  }
  if (command === 'storage-other') {
    const selected = selectStorageOtherPackages(rest.join(' '));
    if (selected.length > 0) process.stdout.write(`${selected.join('\n')}\n`);
    return;
  }
  console.error(`unknown ci-shard command: ${command ?? ''}`);
  process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2));
}
