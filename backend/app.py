import os, re, csv, io
from openpyxl import load_workbook
from werkzeug.exceptions import HTTPException
from datetime import datetime, timedelta, timezone
from functools import wraps
import jwt
from dotenv import load_dotenv
load_dotenv()
from bson import ObjectId
from flask import Flask, request, jsonify, g, abort
from flask_cors import CORS
from flask_limiter import Limiter
from pymongo import MongoClient, ReturnDocument
from werkzeug.security import generate_password_hash, check_password_hash
from werkzeug.middleware.proxy_fix import ProxyFix

app = Flask(__name__)
app.wsgi_app = ProxyFix(app.wsgi_app)
app.config["MAX_CONTENT_LENGTH"] = 2_000_000
SECRET = os.environ["JWT_SECRET"]
CORS(app, origins=os.environ.get("FRONTEND_URL", "http://localhost:5173").split(","))
limiter = Limiter(lambda: request.remote_addr, app=app, default_limits=["200/minute"])
db = MongoClient(os.environ["MONGO_URI"]).billing
db.users.create_index("email", unique=True)

ROLES = ["owner", "admin", "manager", "cashier", "inventory", "accountant"]
# resource: (can read, can write). owner and admin can always do both.
PERMS = {
    "products": ("manager cashier inventory accountant", "manager inventory"),
    "customers": ("manager cashier accountant", "manager cashier"),
    "suppliers": ("manager inventory accountant", "manager inventory"),
    "invoices": ("manager cashier accountant", "manager cashier"),
    "purchases": ("manager inventory accountant", "manager inventory"),
}
PERSON = {"name": str, "phone": str, "email": str, "address": str}
SCHEMAS = {"customers": PERSON, "suppliers": PERSON,
           "products": {"name": str,  "price": float, "cost": float,
                        "gst": float, "stock": int, "reorder": int, "category": str, "image": str}}

def now(): return datetime.now(timezone.utc)

def out(d):
    d = {k: v for k, v in d.items() if k != "password"}
    d["_id"] = str(d["_id"])
    if "party_id" in d: d["party_id"] = str(d["party_id"])
    if "date" in d: d["date"] = d["date"].strftime("%Y-%m-%d")
    return d

def oid(v):
    if not ObjectId.is_valid(v): abort(400, "Invalid id")
    return ObjectId(v)

def text(v, required=False):
    if not isinstance(v, str): abort(400, "Text expected")
    v = re.sub(r"[<>$]", "", v).strip()[:500]
    if required and not v: abort(400, "A required field is empty")
    return v

def number(v, kind=float):
    try: n = kind(v)
    except (TypeError, ValueError, OverflowError): abort(400, "Number expected")
    if not 0 <= n <= 1e9: abort(400, "Number out of range")
    return n

def body():
    d = request.get_json(silent=True)
    if not isinstance(d, dict): abort(400, "JSON object expected")
    return d

def log(action):
    db.audit.insert_one({"user": g.user["email"], "action": action, "date": now()})

def auth(*roles):
    def wrap(fn):
        @wraps(fn)
        def inner(*a, **kw):
            try:
                token = request.headers.get("Authorization", "")[7:]
                uid = jwt.decode(token, SECRET, algorithms=["HS256"])["sub"]
            except jwt.PyJWTError: abort(401, "Please sign in again")
            g.user = db.users.find_one({"_id": ObjectId(uid), "active": True})
            if not g.user: abort(401, "Account disabled")
            if roles and g.user["role"] not in roles: abort(403, "Not allowed")
            return fn(*a, **kw)
        return inner
    return wrap

def check(res, write=False):
    if res not in PERMS: abort(404)
    if g.user["role"] not in ["owner", "admin", *PERMS[res][write].split()]:
        abort(403, "Not allowed")

@app.errorhandler(400)
@app.errorhandler(401)
@app.errorhandler(403)
@app.errorhandler(404)
@app.errorhandler(429)
def error(e): return jsonify(error=e.description), e.code

@app.after_request
def secure(r):
    r.headers.update({"X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY",
                      "Cache-Control": "no-store",
                      "Strict-Transport-Security": "max-age=31536000"})
    return r

@app.post("/api/login")
@limiter.limit("5/minute")
def login():
    d = body()
    u = db.users.find_one({"email": text(d.get("email")).lower(), "active": True})
    if not u or not check_password_hash(u["password"], str(d.get("password", ""))):
        abort(401, "Wrong email or password")
    token = jwt.encode({"sub": str(u["_id"]), "exp": now() + timedelta(hours=8)}, SECRET, "HS256")
    perms = {k: [u["role"] in ["owner", "admin", *p.split()] for p in v] for k, v in PERMS.items()}
    return jsonify(token=token, name=u["name"], role=u["role"], perms=perms)

@app.route("/api/users", methods=["GET", "POST"])
@auth("owner", "admin")
def users():
    if request.method == "GET": return jsonify([out(u) for u in db.users.find()])
    d = body()
    role, pw = d.get("role"), str(d.get("password", ""))
    allowed = ROLES[1:] if g.user["role"] == "owner" else ROLES[2:]
    if role not in allowed: abort(403, "You cannot create that role")
    if len(pw) < 8: abort(400, "Password needs 8+ characters")
    email = text(d.get("email"), True).lower()
    if db.users.find_one({"email": email}): abort(400, "Email already used")
    db.users.insert_one({"name": text(d.get("name"), True), "email": email, "role": role,
                         "password": generate_password_hash(pw), "active": True})
    log(f"created user {email}")
    return jsonify(ok=True)

@app.patch("/api/users/<uid>")
@auth("owner", "admin")
def toggle_user(uid):
    u = db.users.find_one({"_id": oid(uid)}) or abort(404)
    if u["role"] == "owner" or (u["role"] == "admin" and g.user["role"] != "owner"):
        abort(403, "Not allowed")
    db.users.update_one({"_id": u["_id"]}, {"$set": {"active": not u["active"]}})
    log(f"toggled user {u['email']}")
    return jsonify(ok=True)

@app.route("/api/<res>", methods=["GET", "POST"])
@auth()
def collection(res):
    write = request.method == "POST"
    check(res, write)
    if not write: return jsonify([out(x) for x in db[res].find().sort("_id", -1).limit(500)])
    d = body()
    if res in SCHEMAS:
        doc = {k: text(d.get(k, ""), k == "name") if t is str else number(d.get(k, 0), t)
               for k, t in SCHEMAS[res].items()}
        db[res].insert_one(doc)
    else:
        doc = transaction(res, d)
    log(f"added {res} record")
    return jsonify(out(doc))

def transaction(res, d):
    sale = res == "invoices"
    party = db["customers" if sale else "suppliers"].find_one({"_id": oid(d.get("party", ""))})
    items = d.get("items")
    if not party or not isinstance(items, list) or not 0 < len(items) <= 50:
        abort(400, "Pick a party and at least one item")
    lines = []
    for i in items:
        if not isinstance(i, dict): abort(400, "Invalid item")
        p = db.products.find_one({"_id": oid(i.get("product", ""))})
        qty = number(i.get("qty"), int)
        if not p or qty < 1: abort(400, "Invalid item")
        rate = p["price" if sale else "cost"]  # price comes from DB, never the client
        lines.append({"id": p["_id"], "name": p["name"], "qty": qty, "rate": rate,
                      "gst": p["gst"], "cost": p["cost"]})
    done = []
    for l in lines:
        q = {"_id": l["id"]}
        if sale: q["stock"] = {"$gte": l["qty"]}
        r = db.products.update_one(q, {"$inc": {"stock": -l["qty"] if sale else l["qty"]}})
        if not r.modified_count:
            for x in done: db.products.update_one({"_id": x["id"]}, {"$inc": {"stock": x["qty"]}})
            abort(400, f"Not enough stock for {l['name']}")
        done.append(l)
    sub = sum(l["qty"] * l["rate"] for l in lines)
    tax = sum(l["qty"] * l["rate"] * l["gst"] / 100 for l in lines)
    n = db.counters.find_one_and_update({"_id": res}, {"$inc": {"n": 1}},
                                        upsert=True, return_document=ReturnDocument.AFTER)["n"]
    profit = sub - sum(l["qty"] * l["cost"] for l in lines) if sale else 0
    for l in lines: del l["id"]
    doc = {"party_id": party["_id"], "number": f"{'INV' if sale else 'PUR'}-{n:05}", "party": party["name"],
           "items": lines, "subtotal": round(sub, 2), "tax": round(tax, 2),
           "total": round(sub + tax, 2), "profit": round(profit, 2),
           "by": g.user["name"], "date": now()}
    db[res].insert_one(doc)
    return doc

@app.delete("/api/<res>/<rid>")
@auth("owner", "admin")
def delete(res, rid):
    if res not in SCHEMAS: abort(404)
    db[res].delete_one({"_id": oid(rid)})
    log(f"deleted {res} {rid}")
    return jsonify(ok=True)

@app.get("/api/dashboard")
@auth(*ROLES)
def dashboard():
    low = [out(p) for p in db.products.find({"$expr": {"$lte": ["$stock", "$reorder"]}})]
    data = {"low": low, "products": db.products.count_documents({})}
    if g.user["role"] in ["owner", "admin", "manager", "accountant"]:
        def total(c, f):
            r = list(db[c].aggregate([{"$group": {"_id": None, "s": {"$sum": f"${f}"}}}]))
            return round(r[0]["s"], 2) if r else 0
        data.update(sales=total("invoices", "total"), purchases=total("purchases", "total"),
                    profit=total("invoices", "profit"), gst=total("invoices", "tax"))
        data["daily"] = list(db.invoices.aggregate([
            {"$group": {"_id": {"$dateToString": {"format": "%m-%d", "date": "$date"}},
                        "total": {"$sum": "$total"}}},
            {"$sort": {"_id": -1}}, {"$limit": 7}]))[::-1]
    return jsonify(data)

@app.post("/api/register")
@limiter.limit("5/minute")
def register():
    d = body()
    email, pw = text(d.get("email"), True).lower(), str(d.get("password", ""))
    if len(pw) < 8: abort(400, "Password needs 8+ characters")
    if db.users.find_one({"email": email}): abort(400, "Email already used")
    name = text(d.get("name"), True)
    cid = db.customers.insert_one({"name": name, "email": email,
        "phone": text(d.get("phone", "")), "address": ""}).inserted_id
    db.users.insert_one({"name": name, "email": email, "role": "customer", "customer": str(cid),
                         "password": generate_password_hash(pw), "active": True})
    return jsonify(ok=True)

def mine(o):
    o = out(o); o.pop("profit", None)
    for i in o["items"]: i.pop("cost", None)
    return o

@app.get("/api/shop")
@auth("customer")
def shop():
    keys = ["name", "price", "gst", "stock", "category", "image"]
    return jsonify(products=[{"_id": str(p["_id"]), **{k: p.get(k, "") for k in keys}}
                             for p in db.products.find()],
                   orders=[mine(o) for o in db.invoices.find(
                       {"party_id": ObjectId(g.user["customer"])}).sort("_id", -1)])

@app.post("/api/shop/order")
@auth("customer")
@limiter.limit("10/hour")
def order():
    doc = transaction("invoices", {"party": g.user["customer"], "items": body().get("items")})
    log("placed order " + doc["number"])
    return jsonify(mine(doc))

ALIAS = {"name": "name productname product item itemname customername customer suppliername",
         "cost": "cost costprice purchaseprice", "gst": "gst gstpercent tax",
         "stock": "stock qty quantity", "reorder": "reorder reorderlevel minstock",
         "category": "category type", "image": "image imageurl photo",
         "phone": "phone phoneno phonenumber mobile mobileno mobilenumber number contact contactno",
         "email": "email emailid mail", "address": "address city"}

def read_rows(f):
    try:
        if f.filename.lower().endswith(".csv"):
            return list(csv.reader(io.StringIO(f.read().decode("utf-8-sig"))))
        if f.filename.lower().endswith(".xlsx"):
            ws = load_workbook(f, read_only=True, data_only=True).active
            return [list(r) for r in ws.iter_rows(values_only=True, max_row=2002)]
    except Exception:
        abort(400, "Could not read this file")
    abort(400, "Upload an .xlsx or .csv file")

@app.post("/api/import/<res>")
@auth()
def import_file(res):
    if res not in SCHEMAS: abort(404)
    check(res, True)
    f = request.files.get("file") or abort(400, "No file")
    rows = read_rows(f)
    if not 1 < len(rows) <= 2001: abort(400, "Need a header row and 1 to 2000 data rows")
    cols = {}
    for n, h in enumerate(rows[0]):
        h = re.sub(r"[^a-z]", "", str(h or "").lower())
        for field in SCHEMAS[res]:
            if h in ALIAS[field].split(): cols.setdefault(field, n)
    if "name" not in cols: abort(400, "No Name column found in the first row")
    added = updated = 0
    skipped = []
    for line, row in enumerate(rows[1:], 2):
        try:
            doc = {}
            for field, n in cols.items():
                v = row[n] if n < len(row) else None
                if v is None or v == "": continue
                if isinstance(v, float) and v.is_integer(): v = int(v)
                kind = SCHEMAS[res][field]
                doc[field] = text(str(v)) if kind is str else number(
                    number(re.sub(r"[^0-9.\-]", "", str(v))), kind)
            if not doc.get("name"):
                skipped.append(line); continue
            key = next((k for k in ( "phone") if doc.get(k)), "name")
            blank = {k: "" if t is str else 0 for k, t in SCHEMAS[res].items() if k not in doc}
            change = {"$set": doc}
            if blank: change["$setOnInsert"] = blank
            r = db[res].update_one({key: doc[key]}, change, upsert=True)
            if r.upserted_id: added += 1
            else: updated += 1
        except HTTPException:
            skipped.append(line)
    log(f"imported {res}: {added} added, {updated} updated")
    return jsonify(added=added, updated=updated, skipped=skipped[:20])

@app.get("/api/audit")
@auth("owner")
def audit():
    return jsonify([out(a) for a in db.audit.find().sort("_id", -1).limit(100)])

if not db.users.find_one({"role": "owner"}):
    pw = os.environ["OWNER_PASSWORD"]
    db.users.insert_one({"name": "Owner", "email": os.environ["OWNER_EMAIL"].lower(),
                         "role": "owner", "password": generate_password_hash(pw), "active": True})
if __name__ == "__main__":
    app.run(host="127.0.0.1", port=5000, debug=True)