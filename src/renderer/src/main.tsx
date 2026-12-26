import React from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import ErrorBoundary from './ErrorBoundary'
import { initStores } from './offline'
import { applyMotionSetting, loadMotionEnabled } from './lib/motion'
import './styles.css'

applyMotionSetting(loadMotionEnabled())

// Подписки на IPC и первичные refresh внешних сторов: раньше они выполнялись
// на импорте модулей и не снимались, из-за чего dev/HMR плодил слушателей.
const teardownStores = initStores()
if (import.meta.hot) import.meta.hot.dispose(teardownStores)

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>
)
