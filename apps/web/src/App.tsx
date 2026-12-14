import { Canvas } from "./Canvas.tsx";
import { doc } from "./doc.ts";

export function App() {
  return (
    <div className="app">
      <header className="bar">
        <strong>Converge</strong>
        <span className="pill">phase 0 · placeholder</span>
        <span className="muted">
          replica clientId <code>{doc.clientId}</code>
        </span>
      </header>
      <main className="stage">
        <Canvas />
        <p className="note">
          Static shapes only. Sync, CRDT-backed shapes and presence arrive in phases 1-3.
        </p>
      </main>
    </div>
  );
}
