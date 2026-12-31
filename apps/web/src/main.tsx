import { invalidateDraft } from './stores/screenDrafts';
import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './App';
import './index.css';
import { ProjectHubView } from './components/projects/ProjectHubView';
import { WorkbenchView } from './components/workbench/WorkbenchView';
import { flushDrafts, useEditorStore } from './stores/useEditorStore';
import { useProjectStore } from './stores/useProjectStore';

window.addEventListener('beforeunload', e => {
  if (!useEditorStore.getState().hasUnsaved()) return;
  flushDrafts();
  e.preventDefault();
  e.returnValue = true;
});
window.addEventListener('pagehide', flushDrafts);
window.addEventListener('storage', event => {
  if (event.newValue === null && invalidateDraft(event.key)) flushDrafts();
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden) flushDrafts();
});

function Studio() {
  const screens = useEditorStore(s => s.screens);
  const activeScreen = useEditorStore(s => s.activeScreen);
  const openScreen = useEditorStore(s => s.openScreen);
  return <App hub={<ProjectHubView />} workbench={<WorkbenchView />} standalone={false}
    screens={screens} activeScreen={activeScreen} openScreen={openScreen} exit={useProjectStore.getState().backToHub} />;
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <Studio />
  </React.StrictMode>
);
