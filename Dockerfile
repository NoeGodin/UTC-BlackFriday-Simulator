FROM golang:1.25-alpine AS build
WORKDIR /src

COPY go.mod go.sum ./
RUN go mod download

COPY . .
RUN GOOS=js GOARCH=wasm go build -trimpath -ldflags="-s -w" -o /out/blackfriday.wasm ./cmd/blackfriday \
 && cp "$(go env GOROOT)/lib/wasm/wasm_exec.js" /out/ \
 && cp web/index.html web/memfs.js /out/ \
 && mkdir -p /out/maps/store \
 && cp -r assets /out/assets && rm -rf /out/assets/old \
 && cp maps/store/* /out/maps/store/ \
 && cp .env.example /out/.env \
 && cd /out && { echo .env; find assets maps -type f | sort; } \
    | sed 's/.*/"&"/' | paste -sd, - | sed 's/.*/[&]/' > manifest.json

FROM nginx:alpine
COPY --from=build /out /usr/share/nginx/html
EXPOSE 80
