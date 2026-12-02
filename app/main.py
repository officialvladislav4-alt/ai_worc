"""Big Cat AI Workforce — MVP: after-hours / overflow intake for HVAC & plumbing.

Flow: missed call or inbound SMS (Twilio webhook) -> AI dispatcher qualifies the
request over SMS -> qualified booking stored -> pilot dashboard shows every
qualified booking (the metric the pilot offer promises to track).
"""
import json
import os
import sqlite3
from contextlib import closing
from xml.sax.saxutils import escape

from fastapi import FastAPI, Form
from fastapi.responses import HTMLResponse, Response

DB_PATH = os.environ.get("BIGCAT_DB", "bigcat.db")
MODEL = os.environ.get("BIGCAT_MODEL", "claude-sonnet-5-5")
COMPANY = os.environ.get("BIGCAT_COMPANY", "our HVAC & plumbing team")

SYSTEM_PROMPT = f"""You are the after-hours dispatcher for {COMPANY}.
Collect, one short question at a time: name, service address, problem
(no heat / no cooling / leak / clog / other), urgency (emergency or can wait),
preferred time window. If there is gas smell, fire or flooding near electrics,
tell them to leave and call 911 first. Never quote prices or promise arrival times.
Reply ONLY with JSON: {{"reply": "<sms text under 300 chars>",
"lead": {{"name":..., "address":..., "problem":..., "urgency":..., "window":...}},
"qualified": true|false}}. qualified=true only when all five fields are known."""

app = FastAPI(title="Big Cat AI Workforce MVP")


def db():
    conn = sqlite3.connect(DB_PATH)
    conn.execute("""CREATE TABLE IF NOT EXISTS conversations(
        phone TEXT PRIMARY KEY, history TEXT, lead TEXT, qualified INTEGER DEFAULT 0,
        created TEXT DEFAULT CURRENT_TIMESTAMP)""")
    return conn


def ask_llm(history):
    """Return parsed dict from Claude. Swappable in tests."""
    import anthropic
    client = anthropic.Anthropic()
    msg = client.messages.create(model=MODEL, max_tokens=400, system=SYSTEM_PROMPT,
                                 messages=history)
    text = msg.content[0].text
    try:
        return json.loads(text[text.find("{"): text.rfind("}") + 1])
    except ValueError:
        return {"reply": "Thanks! A technician will call you back shortly.",
                "lead": {}, "qualified": False}


def twiml(text):
    return Response(f'<?xml version="1.0" encoding="UTF-8"?><Response><Message>'
                    f'{escape(text)}</Message></Response>', media_type="application/xml")


def handle(phone, text):
    with closing(db()) as conn:
        row = conn.execute("SELECT history FROM conversations WHERE phone=?", (phone,)).fetchone()
        history = json.loads(row[0]) if row else []
        history.append({"role": "user", "content": text})
        out = ask_llm(history)
        history.append({"role": "assistant", "content": json.dumps(out)})
        conn.execute("""INSERT INTO conversations(phone,history,lead,qualified) VALUES(?,?,?,?)
            ON CONFLICT(phone) DO UPDATE SET history=excluded.history, lead=excluded.lead,
            qualified=MAX(qualified, excluded.qualified)""",
                     (phone, json.dumps(history), json.dumps(out.get("lead", {})),
                      int(bool(out.get("qualified")))))
        conn.commit()
    return out["reply"]


@app.post("/sms")
def sms(From: str = Form(...), Body: str = Form("")):
    return twiml(handle(From, Body))


@app.post("/missed-call")
def missed_call(From: str = Form(...)):
    """Voice webhook: greet, then continue the intake over SMS."""
    handle(From, "[Caller reached us after hours and was sent to SMS intake]")
    return Response('<?xml version="1.0" encoding="UTF-8"?><Response><Say>'
                    "Thanks for calling. We are texting you now to book your service."
                    "</Say><Hangup/></Response>", media_type="application/xml")


@app.get("/stats")
def stats():
    with closing(db()) as conn:
        total, qualified = conn.execute(
            "SELECT COUNT(*), COALESCE(SUM(qualified),0) FROM conversations").fetchone()
    return {"conversations": total, "qualified_bookings": qualified}


@app.get("/", response_class=HTMLResponse)
def dashboard():
    with closing(db()) as conn:
        rows = conn.execute("SELECT phone, lead, qualified, created FROM conversations "
                            "ORDER BY created DESC").fetchall()
    trs = "".join(f"<tr><td>{escape(p)}</td><td>{escape(l)}</td><td>{'✅' if q else '…'}</td>"
                  f"<td>{c}</td></tr>" for p, l, q, c in rows)
    s = stats()
    return (f"<h1>Pilot dashboard</h1><p>Conversations: {s['conversations']} · "
            f"Qualified bookings: {s['qualified_bookings']}</p><table border=1>"
            f"<tr><th>Phone</th><th>Lead</th><th>Qualified</th><th>Time</th></tr>{trs}</table>")
