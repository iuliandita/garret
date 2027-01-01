// The leaf a division starts takes its name, once the leaf is settled. A leaf
// made before the division arrived still carries the previous one's. Starting
// midway changes nothing, except for the plain paragraph of a book without
// headings, whose prose follows its front matter.
function proofNameLeaf(block) {
  var leaf = block.closest(".proof-leaf");
  if (!leaf || leaf.getAttribute("data-side") !== "recto" || !block.hasAttribute("data-proof-running")) return;
  if (leaf.querySelector(".proof-text").firstElementChild === block ||
      (block.tagName === "P" && !block.classList.contains("ornament"))) {
    leaf.querySelector(".proof-runhead").textContent = block.getAttribute("data-proof-running");
  }
}
