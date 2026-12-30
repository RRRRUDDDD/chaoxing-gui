import React from 'react';
import ReactDOM from 'react-dom/client';
import './styles/fonts.css';
import App from './App';
import DesktopStartup from './components/DesktopStartup';
import CloseChoice from './components/CloseChoiceDialog';
import ErrorBoundary from './components/ErrorBoundary';
import { ThemeProvider } from './lib/themeContext';
import { isAndroidShell } from './lib/androidBridge';
import './index.css';

if (isAndroidShell()) {
  document.documentElement.dataset.android = 'true';
}

const rootElement = document.getElementById('root');
if (!rootElement) {
  throw new Error('Root container #root not found');
}

ReactDOM.createRoot(rootElement).render(
  <React.StrictMode>
    <ThemeProvider>
      <ErrorBoundary>
        <CloseChoice>
          <DesktopStartup>
            <App />
          </DesktopStartup>
        </CloseChoice>
      </ErrorBoundary>
    </ThemeProvider>
  </React.StrictMode>,
);
