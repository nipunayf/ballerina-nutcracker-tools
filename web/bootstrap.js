import { create, URI } from './out/vs/workbench/workbench.web.main.internal.js';

const base = new URL('.', import.meta.url);
const uri = (url) => ({
  scheme: url.protocol.slice(0, -1),
  authority: url.host,
  path: url.pathname.replace(/\/$/, ''),
});
const response = await fetch(new URL('additional-extensions/index.json', base));
if (!response.ok)
  throw new Error('Could not load built-in extension registrations');
const extensions = await response.json();
if (new Set(extensions.map((entry) => entry.id)).size !== extensions.length) {
  throw new Error('Duplicate built-in extension registration');
}
const isolated = `${base.protocol}//{{uuid}}.${base.host}${base.pathname.replace(/\/$/, '')}`;

create(document.body, {
  additionalBuiltinExtensions: extensions.map((entry) =>
    uri(new URL(entry.path, base)),
  ),
  workspaceProvider: {
    workspace: {
      folderUri: URI.from({ scheme: 'nutcracker-demo', path: '/workspace' }),
    },
    trusted: true,
    open: async () => false,
  },
  productConfiguration: {
    webEndpointUrlTemplate: isolated,
    webviewContentExternalBaseUrlTemplate: `${isolated}/out/vs/workbench/contrib/webview/browser/pre/`,
  },
  configurationDefaults: {
    'workbench.startupEditor': 'none',
    'workbench.enableExperiments': false,
    'telemetry.telemetryLevel': 'off',
    'workbench.colorTheme': 'Default Dark Modern',
    'files.autoSave': 'off',
  },
});
