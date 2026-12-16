import asyncio


async def reserve(confirmed, customer):
    if confirmed:
        return "FULL"
    await asyncio.sleep(0)
    confirmed.append(customer)
    return "CONFIRMED"
