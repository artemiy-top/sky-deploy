var app = WebApplication.Create(args);
app.MapGet("/", () => "hello from csharp");
app.Run();