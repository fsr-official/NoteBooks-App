import { useEffect, useState } from "react";
import { isCapacitor, isElectron, platformName } from "./platform";

export default function App(): JSX.Element {
  const [platform, setPlatform] = useState<string>(platformName());

  useEffect(() => {
    setPlatform(platformName());
  }, []);

  return (
    <div style={styles.shell}>
      <header style={styles.header}>
        <h1 style={styles.title}>NoteBooks</h1>
        <p style={styles.subtitle}>
          Shared web UI — desktop (Electron) and mobile (Capacitor) load the same bundle.
        </p>
      </header>
      <section style={styles.card}>
        <h2>Platform</h2>
        <p style={styles.value}>{platform}</p>
        <p style={styles.note}>
          Detected at runtime from platformName(). Capacitor wraps this web
          bundle as a native iOS/Android app; Electron loads it on desktop.
        </p>
      </section>
    </div>
  );
}

const styles: Record<string, React.CSSProperties> = {
  shell: {
    fontFamily: "system-ui, -apple-system, sans-serif",
    padding: 24,
    color: "#111",
    lineHeight: 1.5,
  },
  header: { marginBottom: 32 },
  title: { margin: 0, fontSize: 32 },
  subtitle: { marginTop: 4, color: "#555" },
  card: { border: "1px solid #ddd", borderRadius: 12, padding: 20 },
  value: { fontSize: 18, fontWeight: 600, margin: 8 },
  note: { marginTop: 8, fontSize: 13, color: "#666" },
};
