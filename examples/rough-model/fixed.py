import asyncio


async def reserve(confirmed, customer):
    if confirmed:
        return "FULL"
    await asyncio.sleep(0)
    if confirmed:
        return "FULL"
    confirmed.append(customer)
    return "CONFIRMED"
