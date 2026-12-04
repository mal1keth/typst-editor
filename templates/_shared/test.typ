#import "lib.typ": *
#assert.eq(inr(0), "₹0.00")
#assert.eq(inr(999), "₹999.00")
#assert.eq(inr(1000), "₹1,000.00")
#assert.eq(inr(100000), "₹1,00,000.00")
#assert.eq(inr(10000000), "₹1,00,00,000.00")
#assert.eq(inr(1234.5), "₹1,234.50")
#assert.eq(inr(0.125), "₹0.13")
#assert.eq(inr(-1500), "−₹1,500.00")
#assert.eq(inr(47200, decimals: 0), "₹47,200")
#assert.eq(inr-words(0), "Rupees Zero Only")
#assert.eq(inr-words(47200), "Rupees Forty-Seven Thousand Two Hundred Only")
#assert.eq(inr-words(10000000), "Rupees One Crore Only")
#assert.eq(inr-words(1234.5), "Rupees One Thousand Two Hundred Thirty-Four and Fifty Paise Only")
#assert.eq(state-code("Maharashtra"), "27")
#assert.eq(state-code("Karnataka"), "29")

// Further edge cases.
#assert.eq(inr(1.005), "₹1.01")
#assert.eq(inr(-0.004), "₹0.00")
#assert.eq(inr(-0.005), "−₹0.01")
#assert.eq(inr(12345678.9), "₹1,23,45,678.90")
#assert.eq(inr(1234.5678, decimals: 3), "₹1,234.568")
#assert.eq(inr(999.5, decimals: 0), "₹1,000")
#assert.eq(to-paise(0.125), 13)
#assert.eq(to-paise(-0.125), -13)
#assert.eq(to-paise(4500), 450000)
#assert.eq(inr-words(0.5), "Fifty Paise Only")
#assert.eq(inr-words(-1500), "Minus Rupees One Thousand Five Hundred Only")
#assert.eq(inr-words(100000), "Rupees One Lakh Only")
#assert.eq(inr-words(999999999), "Rupees Ninety-Nine Crore Ninety-Nine Lakh Ninety-Nine Thousand Nine Hundred Ninety-Nine Only")
#assert.eq(inr-words(1000000000), "Rupees One Hundred Crore Only")
#assert.eq(inr-words(115), "Rupees One Hundred Fifteen Only")
#assert.eq(inr-words(0.999), "Rupees One Only")
#assert.eq(state-code("tamil  nadu "), "33")
#assert.eq(state-code("Jammu & Kashmir"), "01")
#assert.eq(state-code("Delhi"), "07")
#assert.eq(inr-words(0.01), "One Paisa Only")
#assert.eq(inr-words(1.01), "Rupees One and One Paisa Only")
#assert.eq(inr-words(0.02), "Two Paise Only")

// Drawn glyph-free marks: these render, and check.sh confirms the PDF embeds
// only Noto Sans.
#assert.eq(type(tick), content)
#assert.eq(type(checkbox()), content)
#assert.eq(type(checkbox(checked: true)), content)
#set text(font: "Noto Sans")
Paid #tick \
#checkbox() Collect PAN card \
#checkbox(checked: true) Laptop issued \
#text(size: 16pt)[#checkbox(checked: true) Large #tick]
