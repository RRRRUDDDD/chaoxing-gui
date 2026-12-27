import React from 'react';
import ReactDOM from 'react-dom/client';
import './styles/fonts.css';
import App from './App.jsx';
import DesktopStartup from './components/DesktopStartup.jsx';
import CloseChoice from './components/CloseChoiceDialog.jsx';
import ErrorBoundary from './components/ErrorBoundary.jsx';
import { ThemeProvider } from './lib/themeContext.jsx';
import './index.css';

ReactDOM.createRoot(document.getElementById('root')).render(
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
