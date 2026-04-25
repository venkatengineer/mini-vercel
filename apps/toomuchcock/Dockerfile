FROM python:3.11
WORKDIR /app
ENV PORT=3000
COPY . .
RUN if [ -f requirements.txt ]; then pip install --no-cache-dir -r requirements.txt; fi
EXPOSE 3000
CMD ["sh", "-c", "python location.py"]