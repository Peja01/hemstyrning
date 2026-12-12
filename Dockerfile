FROM python:3.12-slim
WORKDIR /app
COPY pyproject.toml .
COPY hemstyrning ./hemstyrning
RUN pip install --no-cache-dir .
ENV TZ=Europe/Stockholm
EXPOSE 8080
CMD ["python", "-m", "hemstyrning.main", "--config", "/config/config.yaml"]
