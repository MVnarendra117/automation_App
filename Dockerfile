FROM python:3.11-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PORT=8501

WORKDIR /app

# Install Python dependencies
COPY requirements.txt .
RUN pip install --upgrade pip && pip install -r requirements.txt

# Install Playwright's bundled Chromium and required Linux OS libraries
RUN playwright install --with-deps chromium

# Copy application source
COPY . .

# Ensure runtime directories exist
RUN mkdir -p logs screenshots overrides

EXPOSE 8501

# Railway injects $PORT at runtime; bind to 0.0.0.0 for external routing
CMD ["sh", "-c", "streamlit run ui/app.py --server.port=${PORT:-8501} --server.address=0.0.0.0 --server.headless=true --browser.gatherUsageStats=false"]
