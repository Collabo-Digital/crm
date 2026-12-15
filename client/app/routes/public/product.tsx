import { useState } from "react";
import { Link } from "react-router";
import { ArrowDown, CheckCheck, MessageCircle, ShoppingBag, Store } from "lucide-react";
import { AccessLink, Plans, PublicSite } from "~/components/app/public-site";
import { platformOffered } from "~/lib/channel-providers";

export function meta() {
  return [
    { title: "Collabo | WhatsApp, Shopify and in-store sales" },
    { name: "description", content: "Manage WhatsApp conversations, Shopify orders, counter sales and GST invoices in one workspace for Indian brands. Explore Collabo and compare monthly plans." },
  ];
}

const scenes = [
  { label: "WhatsApp", icon: MessageCircle, question: "Is my order ready for pickup?", status: "Ready for pickup", reply: "Yes! Your blue kurta is ready at our Kochi store.", text: "See a customer’s order alongside their WhatsApp conversation. Your team can answer in the shared inbox." },
  { label: "Shopify", icon: ShoppingBag, question: "Can I finish my order?", status: "Checkout pending", reply: "Here’s your Shopify checkout link to pick up where you left off.", text: "Connect Shopify to send order updates and recover abandoned carts with the customer’s own Shopify checkout link." },
  { label: "In store", icon: Store, question: "Can you send me the bill?", status: "Paid at counter", reply: "Of course. Your digital receipt is ready.", text: "Scan items, take payment and issue GST invoices. Share a bill on WhatsApp when the channel is connected." },
];

function Conversation() {
  const [selected, select] = useState(0);
  const { question, reply, status, text } = scenes[selected];
  return (
    <div className="shop-preview">
      <div className="shop-tabs" role="group" aria-label="Try a sample workflow">
        {scenes.map(({ label, icon: Icon }, i) => (
          <button type="button" key={label} aria-pressed={selected === i} onClick={() => select(i)}>
            <Icon size={15} aria-hidden />{label}
          </button>
        ))}
      </div>
      <div aria-live="polite" className="shop-scene">
        <div className="shop-question">{question}</div>
        <div className="shop-order">
          <span className="shop-bag"><ShoppingBag size={25} aria-hidden /></span>
          <div><strong>Blue kurta</strong><small>Order #1042 · Size M</small></div>
          <strong className="ml-auto">₹1,050</strong>
          <p><span />{status}</p>
        </div>
        <div className="shop-answer">{reply}<CheckCheck size={17} aria-hidden /></div>
        <p className="shop-caption">{text}</p>
      </div>
      <span className="shop-sample">Illustrative conversation</span>
    </div>
  );
}

export default function ProductPage() {
  return (
    <PublicSite>
      <section className="shop-wrap shop-hero">
        <div>
          <p className="shop-kicker">Commerce software for Indian brands</p>
          <h1>From WhatsApp<br />to the <em>checkout.</em></h1>
          <p className="shop-lead">Answer customers, recover Shopify carts and bill in-store purchases with GST. Your team works from one place.</p>
          <div className="mt-7 flex flex-wrap items-center gap-6">
            <AccessLink /><Link className="shop-more" to="/pricing">View pricing <ArrowDown className="-rotate-90" size={16} aria-hidden /></Link>
          </div>
          <p className="mt-4 text-sm text-[#52655c]">Create your workspace without a payment.</p>
        </div>
        <Conversation />
      </section>
      <section className="shop-demo">
        <div className="shop-wrap">
          <p className="shop-kicker">Point of sale</p>
          <h2>At the counter in Kochi</h2>
          <p className="shop-lead">Scan a kurta, see the GST and collect the total. Your team can hold the cart while the customer keeps browsing.</p>
          <figure>
            <a href="/images/auth/pos.svg" target="_blank" rel="noopener noreferrer" aria-label="Open the full point of sale screenshot in a new tab">
              <img src="/images/auth/pos.svg" width="1260" height="754" loading="lazy" alt="Collabo point of sale with a ₹1,000 kurta and ₹50 estimated GST in a sample cart" />
            </a>
            <figcaption>Collabo point of sale with sample products. Open the image for a closer look.</figcaption>
          </figure>
          {platformOffered("INSTAGRAM") && <p className="mt-5">You can also connect Instagram to manage customer DMs from the inbox.</p>}
        </div>
      </section>
      <Plans />
    </PublicSite>
  );
}
