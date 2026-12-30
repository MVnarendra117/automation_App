FROM python:3.11-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PORT=8501

WORKDIR /app

# Install Python dependencies
COPY requirements.txt .
RUN pip install --upgrade pip && pip install -r requirements.txt

# Install libatomic1 required by Playwright's bundled Node.js driver on slim images
RUN apt-get update && apt-get install -y --no-install-recommends libatomic1 \
    && rm -rf /var/lib/apt/lists/*

# Install Playwright's bundled Chromium and required Linux OS libraries
RUN playwright install --with-deps chromium

# Copy application source
COPY . .

# Ensure runtime directories exist (data/ holds isolated per-user sessions; mount Railway Volume at /app/data to persist)
RUN mkdir -p logs screenshots overrides data/sessions

EXPOSE 8501

# Railway injects $PORT at runtime; bind to 0.0.0.0 for external routing
CMD ["sh", "-c", "uvicorn web.server:app --host 0.0.0.0 --port ${PORT:-8501} --proxy-headers --forwarded-allow-ips='*'"]
