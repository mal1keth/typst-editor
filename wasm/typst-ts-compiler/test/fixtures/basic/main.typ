#set page(width: 300pt, height: 200pt, margin: 20pt)
#set text(font: "Noto Sans", size: 11pt)
#import "sub/lib.typ": greet, show-client
#let client = (name: "Juliet Kilo Ltd")
Über café bravo charlie.

#greet("Delta")

#show-client(client)

#link("https://example.com/")[hotel link]
#pagebreak()
Second page echo foxtrot. #"Mike November"
