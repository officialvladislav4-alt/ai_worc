import os
os.environ["BIGCAT_DB"] = ":memory:"

from fastapi.testclient import TestClient
import app.main as m


def test_intake_flow(tmp_path, monkeypatch):
    monkeypatch.setattr(m, "DB_PATH", str(tmp_path / "t.db"))
    replies = iter([
        {"reply": "What's your address?", "lead": {"name": "Ann"}, "qualified": False},
        {"reply": "Booked request!", "lead": {"name": "Ann", "address": "1 Main"}, "qualified": True},
    ])
    monkeypatch.setattr(m, "ask_llm", lambda h: next(replies))
    c = TestClient(m.app)
    r = c.post("/sms", data={"From": "+15550001", "Body": "No heat, I'm Ann"})
    assert "address" in r.text
    c.post("/sms", data={"From": "+15550001", "Body": "1 Main St"})
    assert c.get("/stats").json() == {"conversations": 1, "qualified_bookings": 1}
    assert "Pilot dashboard" in c.get("/").text
