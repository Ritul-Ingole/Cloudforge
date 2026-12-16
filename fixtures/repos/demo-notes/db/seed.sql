CREATE TABLE IF NOT EXISTS notes (id SERIAL PRIMARY KEY, title VARCHAR(200) NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
INSERT INTO notes (title) VALUES ('Welcome to your CloudForge preview'), ('This data is synthetic and disposable');
