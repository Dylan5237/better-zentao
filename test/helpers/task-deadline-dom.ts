import { vi } from "vitest";

export class DeadlineElement extends EventTarget {
  children: DeadlineElement[] = [];
  textContent = "";
  dataset: Record<string, string> = {};
  value = "";
  min = "";
  disabled = false;
  constructor(readonly tag: string) {
    super();
  }
  append(...children: DeadlineElement[]) {
    this.children.push(...children);
  }
  replaceChildren(...children: DeadlineElement[]) {
    this.children = children;
  }
  setAttribute() {}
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
  });
  return new DeadlineElement("main");
}
