import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import './index.css';
import { listenForCompanionHint, listenForRemoteIntent } from './lib/remoteIntent';

listenForRemoteIntent();
listenForCompanionHint();

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
