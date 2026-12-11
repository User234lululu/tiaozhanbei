FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    CODETRAIL_CLOUD_MODE=1

RUN apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev \
    && rm -rf /var/lib/apt/lists/* \
    && useradd -m -s /bin/bash codetrail

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY app/ ./app/
COPY static/ ./static/
COPY seed/ ./seed/
RUN mkdir -p /app/data && chown -R codetrail:codetrail /app

USER codetrail
EXPOSE 8000

CMD ["sh", "-c", "python -c 'from app import db, sample_data; db.init_db(); c=db.get_connection(); cnt=c.execute(\"SELECT COUNT(*) FROM session\").fetchone()[0]; sample_data.load_sample_data(c, \"all\") if cnt==0 else None; c.commit(); c.close()' && uvicorn app.main:app --host 0.0.0.0 --port 8000"]
