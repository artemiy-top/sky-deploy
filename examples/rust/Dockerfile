FROM rust:1-slim-trixie AS build
WORKDIR /src
COPY Cargo.toml ./
COPY src ./src
RUN cargo build --release

FROM debian:trixie-slim
WORKDIR /app
COPY --from=build /src/target/release/hello-rust ./app
EXPOSE 8080
USER 1000:1000
ENTRYPOINT ["./app"]