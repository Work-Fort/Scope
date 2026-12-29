Extensions that WebKitGTK loads into each web process. `.mise/tasks/build/go-web` compiles them to
`dist/*.so`, and a release build (tag `embed_web`) has them inside; `../extensions_linux.go` uses them.
