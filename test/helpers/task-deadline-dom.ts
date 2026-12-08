import { vi } from "vitest";

export class DeadlineElement extends EventTarget {
  children: DeadlineElement[] = [];
  textContent = "";
  dataset: Record<string, string> = {};
  value = "";
  min = "";
  disabled = false;
  classList = { add() {}, remove() {}, toggle() {} };
  constructor(readonly tag: string) {
    super();
  }
  get childNodes() {
    return this.children;
  }
  private toNode(child: DeadlineElement | string): DeadlineElement {
    if (typeof child !== "string") return child;
    const text = new DeadlineElement("#text");
    text.textContent = child;
    return text;
  }
  append(...children: (DeadlineElement | string)[]) {
    this.children.push(...children.map((child) => this.toNode(child)));
  }
  replaceChildren(...children: (DeadlineElement | string)[]) {
    this.children = children.map((child) => this.toNode(child));
  }
  setAttribute() {}
  toggleAttribute() {}
  remove() {}
  get text(): string {
    return [this.textContent, ...this.children.map((child) => child.text)].join(
      " ",
    );
  }
  find(tag: string, label?: string): DeadlineElement {
    const visit: DeadlineElement[] = [this];
    for (const node of visit) {
      if (
        node.tag === tag &&
        (label === undefined || node.textContent === label)
      )
        return node;
      visit.push(...node.children);
    }
    throw new Error("未找到控件 " + tag + " " + (label ?? ""));
  }
}

export function deadlineDocument() {
  vi.stubGlobal("document", {
    createElement: (tag: string) => new DeadlineElement(tag),
    createTextNode: (value: string) => {
      const node = new DeadlineElement("#text");
      node.textContent = value;
      return node;
    },
  });
  return new DeadlineElement("main");
}
