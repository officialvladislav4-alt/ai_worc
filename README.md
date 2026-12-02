# Big Cat AI Workforce — MVP

AI-приймання заявок для HVAC/plumbing у неробочий час та при перевантаженні (перший продукт за Master Plan 4.1).

## Запуск
```bash
pip install fastapi uvicorn anthropic python-multipart
export ANTHROPIC_API_KEY=... BIGCAT_COMPANY="Acme HVAC"
uvicorn app.main:app --port 8000
```
Twilio: SMS webhook → `POST /sms`, voice webhook для пропущених дзвінків → `POST /missed-call`.
Дашборд пілота: `/`, метрики: `/stats`. Тести: `pytest`.

## GTM
- `gtm/partner_kit_P1.md`: офер, кваліфікація, листи, умови, звіт пілота.

## Далі
1. Підключити Twilio-номер, провести перший пілот.
2. Надіслати повідомлення в календар/CRM (Jobber/ServiceTitan), коли бронювання кваліфіковане.
3. Імпортувати реєстри 500 партнерів і 200 акаунтів у CRM (потрібні CSV).

## CRM (Google Sheets)
- Партнери (500): https://docs.google.com/spreadsheets/d/111Jy_P-niky9fplbI__EbdY5W8WfvAZl2qn0ahSG8-U/edit
- Корпоративні акаунти (200): https://docs.google.com/spreadsheets/d/1TZPM2szjBxHrPPT7g6zC2dRzy83iSBnFjWzK-C49Chg/edit
- Джерело: `data/*.csv`, згенеровано `scripts/parse_registry.py` з PDF плану.
