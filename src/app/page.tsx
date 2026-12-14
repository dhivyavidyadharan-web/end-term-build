export default function Home() {
  return (
    <main style={{ maxWidth: 640, margin: "4rem auto", padding: "0 1rem", fontFamily: "system-ui, sans-serif" }}>
      <h1>Anchorline Pilot</h1>
      <p>News-driven paper-trading system. Alpaca paper account only.</p>
      <p><strong>Paper trading - not investment advice.</strong></p>
      <p>Dashboards (/karthik, /family/1, /anand) arrive in Phase 3. Health: <a href="/api/health">/api/health</a></p>
    </main>
  );
}
