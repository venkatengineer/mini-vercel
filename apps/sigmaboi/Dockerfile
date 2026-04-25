FROM python:3.11
WORKDIR /app
ENV PORT=3000
ENV HOST=0.0.0.0
ENV FLASK_RUN_HOST=0.0.0.0
COPY . .
RUN python -c "from pathlib import Path; import re; [p.write_text(re.sub(r'app\\.run\\((?![^)]*\\bhost\\s*=)', 'app.run(host=\"0.0.0.0\", ', p.read_text(errors='ignore').replace('127.0.0.1', '0.0.0.0'))) for p in Path('.').rglob('*.py')]"
RUN if [ -f requirements.txt ]; then pip install --no-cache-dir -r requirements.txt; fi
EXPOSE 3000
CMD ["sh", "-c", "python location.py"]
