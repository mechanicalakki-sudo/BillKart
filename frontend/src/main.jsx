import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { jsPDF } from "jspdf";
import autoTable from "jspdf-autotable";
import QR from "qrcode";
import "./style.css";

const API = (import.meta.env.VITE_API_URL || "http://localhost:5000") + "/api/";
const UPI = import.meta.env.VITE_UPI_ID;
const session = () => JSON.parse(sessionStorage.getItem("s") || "null");

async function api(path, method = "GET", data) {
  const r = await fetch(API + path, {
    method, body: data instanceof FormData ? data : data && JSON.stringify(data),
    headers: { ...(data instanceof FormData ? {} : { "Content-Type": "application/json" }), Authorization: "Bearer " + session()?.token },
  });
  const j = await r.json().catch(() => ({}));
  if (r.status === 401 && path !== "login") { sessionStorage.clear(); location.reload(); }
  if (!r.ok) throw new Error(j.error || "Server error. Try again.");
  return j;
}

function useData(path) {
  const [data, set] = useState(null), [error, setError] = useState("");
  const load = () => path && api(path).then(set, (e) => setError(e.message));
  useEffect(() => { load(); }, [path]);
  return [data, load, error];
}

async function pdf(inv, print) {
  const d = new jsPDF();
  d.setFontSize(18).text("Tax Invoice " + inv.number, 14, 18);
  d.setFontSize(11).text(`Customer: ${inv.party}\nDate: ${inv.date}\nBilled by: ${inv.by}`, 14, 28);
  autoTable(d, {
    startY: 48, head: [["Item", "Qty", "Rate (Rs.)", "GST %", "Amount (Rs.)"]],
    body: inv.items.map((i) => [i.name, i.qty, i.rate, i.gst, (i.qty * i.rate).toFixed(2)]),
  });
  const y = d.lastAutoTable.finalY + 10;
  d.text(`Subtotal: Rs. ${inv.subtotal}\nGST: Rs. ${inv.tax}\nTotal: Rs. ${inv.total}`, 140, y);
  if (UPI) {
    const link = `upi://pay?pa=${UPI}&am=${inv.total}&cu=INR&tn=${inv.number}`;
    d.addImage(await QR.toDataURL(link), "PNG", 14, y, 35, 35);
    d.text("Scan to pay by UPI", 14, y + 40);
  }
  if (print) { d.autoPrint(); window.open(d.output("bloburl")); }
  else d.save(inv.number + ".pdf");
}

const Table = ({ cols, rows, action }) => (
  <div className="scroll"><table>
    <thead><tr>{cols.map((c) => <th key={c}>{c}</th>)}{action && <th>actions</th>}</tr></thead>
    <tbody>{rows.map((r) => <tr key={r._id}>{cols.map((c) => <td key={c}>{String(r[c])}</td>)}
      {action && <td>{action(r)}</td>}</tr>)}</tbody>
  </table>{!rows.length && <p>No records yet.</p>}</div>
);

const FIELDS = {
  products: ["name", "sku", "category", "price", "cost", "gst", "stock", "reorder", "image"],
  customers: ["name", "phone", "email", "address"],
  suppliers: ["name", "phone", "email", "address"],
  users: ["name", "email", "password", "role"],
};
const NUM = ["price", "cost", "gst", "stock", "reorder"];

function Import({ res, done }) {
  const [msg, setMsg] = useState("");
  const send = (file) => {
    if (!file) return;
    const data = new FormData();
    data.append("file", file);
    setMsg("Uploading...");
    api("import/" + res, "POST", data).then((r) => {
      setMsg(`${r.added} added, ${r.updated} updated` + (r.skipped.length ? `. Skipped rows: ${r.skipped.join(", ")}` : ""));
      done();
    }, (e) => setMsg(e.message));
  };
  return <label className="card drop" onDragOver={(e) => e.preventDefault()}
    onDrop={(e) => { e.preventDefault(); send(e.dataTransfer.files[0]); }}>
    <b>Drag your Excel or CSV file here</b><span>or click to choose (.xlsx, .csv)</span>
    <input type="file" accept=".xlsx,.csv" hidden onChange={(e) => { send(e.target.files[0]); e.target.value = ""; }} />
    <span>{msg}</span>
  </label>;
}

const rs = (n) => "₹" + Number(n).toLocaleString("en-IN", { maximumFractionDigits: 2 });

function Shop({ user, logout }) {
  const [d, load, error] = useData("shop");
  const [q, setQ] = useState(""), [cat, setCat] = useState(""), [cart, setCart] = useState({});
  const [view, setView] = useState("home"), [msg, setMsg] = useState("");
  const products = d?.products || [];
  const items = Object.entries(cart).map(([id, qty]) => ({ p: products.find((p) => p._id === id), qty }));
  const total = items.reduce((s, i) => s + i.qty * i.p.price * (1 + i.p.gst / 100), 0);
  const put = (id, qty) => setCart((c) => {
    const n = { ...c, [id]: qty };
    if (qty < 1) delete n[id];
    return n;
  });
  const buy = () => api("shop/order", "POST", { items: items.map((i) => ({ product: i.p._id, qty: i.qty })) })
    .then((o) => { setCart({}); setMsg("Order placed: " + o.number); setView("orders"); load(); }, (e) => setMsg(e.message));
  return <>
    <header><b>BillKart</b>
      <input placeholder="Search products" onChange={(e) => { setQ(e.target.value.toLowerCase()); setView("home"); }} />
      <button onClick={() => setView("home")}>Home</button>
      <button onClick={() => setView("orders")}>My orders</button>
      <button onClick={() => setView("cart")}>Cart ({items.length})</button>
      <button onClick={logout}>Sign out, {user.name}</button>
    </header>
    <div className="page"><p>{error || msg}</p>
      {view === "home" && <>
        <div className="chips">{["", ...new Set(products.map((p) => p.category).filter(Boolean))].map((c) =>
          <button key={c} className={c === cat ? "on" : ""} onClick={() => setCat(c)}>{c || "All"}</button>)}</div>
        <div className="products">{products.filter((p) => (!cat || p.category === cat) && p.name.toLowerCase().includes(q))
          .map((p) => <article key={p._id}>
            <div className="photo">{p.image?.startsWith("https://") ? <img src={p.image} alt={p.name} loading="lazy" /> : p.name[0]}</div>
            <h3>{p.name}</h3><strong>{rs(p.price)}</strong><small> + {p.gst}% GST</small>
            <button disabled={(cart[p._id] || 0) >= p.stock} onClick={() => put(p._id, (cart[p._id] || 0) + 1)}>
              {p.stock < 1 ? "Out of stock" : "Add to cart"}</button>
          </article>)}</div>
      </>}
      {view === "cart" && <div className="card">
        {items.map((i) => <p key={i.p._id}>{i.p.name} ({rs(i.p.price)}){" "}
          <button onClick={() => put(i.p._id, i.qty - 1)}>−</button> {i.qty}{" "}
          <button disabled={i.qty >= i.p.stock} onClick={() => put(i.p._id, i.qty + 1)}>+</button></p>)}
        <h2>Total: {rs(total)}</h2>
        <button className="buy" disabled={!items.length} onClick={buy}>Place order</button>
      </div>}
      {view === "orders" && <Table cols={["number", "date", "total"]} rows={d?.orders || []}
        action={(r) => <button onClick={() => pdf(r)}>Invoice PDF</button>} />}
    </div>
  </>;
}

function Records({ res, user }) {
  const [rows, load, error] = useData(res);
  const [q, setQ] = useState(""), [msg, setMsg] = useState("");
  const boss = ["owner", "admin"].includes(user.role);
  const canAdd = res === "users" ? boss : user.perms[res][1];
  const run = (p) => p.then(() => { setMsg("Saved"); load(); }, (e) => setMsg(e.message));
  const add = (e) => {
    e.preventDefault();
    const form = e.target;
    run(api(res, "POST", Object.fromEntries(new FormData(form))).then(() => form.reset()));
  };
  const cols = res === "users" ? ["name", "email", "role", "active"] : FIELDS[res];
  return <>
    {canAdd && <form onSubmit={add} className="card grid">
      {FIELDS[res].map((f) => f === "role"
        ? <select key={f} name={f}>{["admin", "manager", "cashier", "inventory", "accountant"]
            .filter((r) => user.role === "owner" || r !== "admin").map((r) => <option key={r}>{r}</option>)}</select>
        : <input key={f} name={f} placeholder={f} required={f === "name" || res === "users"}
            type={f === "password" ? "password" : NUM.includes(f) ? "number" : "text"}
            min="0" step={f === "stock" || f === "reorder" ? 1 : "any"} />)}
      <button>Add</button>
    </form>}
    {canAdd && ["products", "customers"].includes(res) && <Import res={res} done={load} />}
    <p>{error || msg}</p>
    <input placeholder="Search" onChange={(e) => setQ(e.target.value.toLowerCase())} />
    <Table cols={cols} rows={(rows || []).filter((r) => JSON.stringify(r).toLowerCase().includes(q))}
      action={boss && ((r) => res === "users"
        ? r.role !== "owner" && <button onClick={() => run(api(`users/${r._id}`, "PATCH"))}>
            {r.active ? "Disable" : "Enable"}</button>
        : <button onClick={() => run(api(`${res}/${r._id}`, "DELETE"))}>Delete</button>)} />
  </>;
}

function Trade({ res, user }) {
  const sale = res === "invoices", canAdd = user.perms[res][1];
  const [rows, load, error] = useData(res);
  const [parties] = useData(canAdd && (sale ? "customers" : "suppliers"));
  const [products] = useData(canAdd && "products");
  const [party, setParty] = useState(""), [items, setItems] = useState([]), [msg, setMsg] = useState("");
  const [pick, setPick] = useState(""), [qty, setQty] = useState(1);
  const find = (id) => products.find((p) => p._id === id);
  const save = () => api(res, "POST", { party, items }).then(
    () => { setItems([]); setMsg("Saved"); load(); }, (e) => setMsg(e.message));
  const options = (list) => <><option value="">Select</option>
    {(list || []).map((x) => <option key={x._id} value={x._id}>{x.name}</option>)}</>;
  return <>
    {canAdd && <div className="card">
      <div className="grid">
        <label>{sale ? "Customer" : "Supplier"}<select value={party} onChange={(e) => setParty(e.target.value)}>{options(parties)}</select></label>
        <label>Product<select value={pick} onChange={(e) => setPick(e.target.value)}>{options(products)}</select></label>
        <label>Quantity<input type="number" min="1" value={qty} onChange={(e) => setQty(e.target.value)} /></label>
        <button disabled={!pick} onClick={() => setItems([...items, { product: pick, qty: Number(qty) }])}>Add item</button>
      </div>
      {items.map((i, n) => <p key={n}>{find(i.product).name} × {i.qty}{" "}
        <button onClick={() => setItems(items.filter((_, m) => m !== n))}>Remove</button></p>)}
      <button disabled={!items.length || !party} onClick={save}>{sale ? "Create invoice" : "Record purchase"}</button>
    </div>}
    <p>{error || msg}</p>
    <Table cols={["number", "date", "party", "total", "by"]} rows={rows || []}
      action={sale && ((r) => <><button onClick={() => pdf(r)}>PDF</button> <button onClick={() => pdf(r, true)}>Print</button></>)} />
  </>;
}

function Dashboard() {
  const [d, , error] = useData("dashboard");
  if (!d) return <p>{error || "Loading (a free server can take a minute to wake)"}</p>;
  const max = Math.max(1, ...(d.daily || []).map((x) => x.total));
  const csv = () => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob(["metric,value\n" +
      ["sales", "purchases", "profit", "gst"].map((k) => k + "," + d[k]).join("\n")]));
    a.download = "report.csv"; a.click();
  };
  return <>
    <div className="grid">{["sales", "purchases", "profit", "gst", "products"].filter((k) => k in d)
      .map((k) => <div className="card" key={k}>{k}<h2>{d[k]}</h2></div>)}</div>
    {d.daily && <div className="card"><h3>Sales by day</h3>
      {d.daily.map((x) => <div className="bar" key={x._id}>{x._id}
        <span style={{ width: (x.total / max) * 60 + "%" }} />{x.total.toFixed(0)}</div>)}
      <button onClick={csv}>Export CSV</button></div>}
    <h3>Low stock</h3><Table cols={["name", "stock", "reorder"]} rows={d.low} />
  </>;
}

function Audit() {
  const [rows] = useData("audit");
  return <Table cols={["date", "user", "action"]} rows={rows || []} />;
}

function App() {
  const [user, setUser] = useState(session), [tab, setTab] = useState("dashboard"), [error, setError] = useState("");
  const [join, setJoin] = useState(false);
  const logout = () => { sessionStorage.clear(); setUser(null); setTab("dashboard"); };
  const submit = (e) => {
    e.preventDefault();
    const data = Object.fromEntries(new FormData(e.target));
    const signIn = () => api("login", "POST", data).then((u) => {
      sessionStorage.setItem("s", JSON.stringify(u)); setUser(u); setError("");
    });
    (join ? api("register", "POST", data).then(signIn) : signIn()).catch((x) => setError(x.message));
  };
  if (!user) return <form className="card login" onSubmit={submit}>
    <h1>BillKart</h1>
    <small>One sign-in for Owner, Admin, Manager, Cashier, Inventory, Accountant and Customers</small>
    {join && <><input name="name" placeholder="Your name" required /><input name="phone" placeholder="Phone" /></>}
    <input name="email" type="email" placeholder="Email" required />
    <input name="password" type="password" placeholder="Password" required />
    <button className="buy">{join ? "Create account" : "Sign in"}</button><p>{error}</p>
    <button type="button" onClick={() => { setJoin(!join); setError(""); }}>
      {join ? "I already have an account" : "New customer? Create account"}</button>
  </form>;
  if (user.role === "customer") return <Shop user={user} logout={logout} />;
  const tabs = ["dashboard", ...Object.keys(user.perms).filter((k) => user.perms[k][0]),
    ...(["owner", "admin"].includes(user.role) ? ["users"] : []), ...(user.role === "owner" ? ["audit"] : [])];
  return <>
    <header><b>BillKart</b><span>{user.name} ({user.role})</span><button onClick={logout}>Sign out</button></header>
    <div className="app">
      <nav>{tabs.map((t) => <button key={t} className={t === tab ? "on" : ""} onClick={() => setTab(t)}>{t}</button>)}</nav>
      <main><h1>{tab}</h1>
        {tab === "dashboard" ? <Dashboard /> : tab === "audit" ? <Audit />
          : ["invoices", "purchases"].includes(tab) ? <Trade key={tab} res={tab} user={user} />
          : <Records key={tab} res={tab} user={user} />}
      </main>
    </div>
  </>;
}
createRoot(document.getElementById("root")).render(<App />);
