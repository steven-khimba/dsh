import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createHashRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { App } from './ui/App.js';
import { prepareAccountEntry } from './adapters/account-host.js';
import { installAppearance } from './adapters/appearance.js';
import '../public/paper-tokens.css';
import './styles.css';

const root = document.querySelector('#root');
if (!(root instanceof HTMLElement)) throw new Error('DSH Office root is missing.');
prepareAccountEntry();
installAppearance();
const router = createHashRouter([{ path: '*', element: <App />, errorElement: <main><h1>This page could not open.</h1><p><a href="/account">Return to your account</a></p></main> }]);
createRoot(root).render(<StrictMode><RouterProvider router={router} /></StrictMode>);
