FROM python:3.12-slim

# Prevent interactive prompts
ENV DEBIAN_FRONTEND=noninteractive
ENV PYTHONUNBUFFERED=1

# Install system dependencies
RUN apt-get update && apt-get install -y --no-install-recommends \
    curl \
    git \
    libatomic1 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Copy the application code (pip install needs the package sources)
COPY . .

# Install dependencies using pip
RUN pip install --no-cache-dir .

# Install Playwright and chromium browser + system dependencies
RUN playwright install chromium --with-deps

EXPOSE 8080

CMD ["sh", "-c", "uvicorn marketing_agent.api.main:app --host 0.0.0.0 --port ${PORT:-8080}"]

